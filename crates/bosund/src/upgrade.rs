//! Wire-compatible `local_upgrade_account` handler (upgrading a local-mode daemon to cloud sync
//! on a remote WSS relay) and unified auto-reconnecting remote WSS relay transport with optional
//! `device_direct` local/remote failover.
//!
//! Matches:
//! - `apps/bosund/src/local-account-upgrade.ts` (`localUpgradeRelay`, `LocalAccountAttachment`, `requireAccountGrant`)
//! - `apps/bosund/src/pair-relay.ts` (`withPairDevice`, `readPairDeviceList`)
//! - `apps/bosund/src/relay-client.ts` (`relayEndpoint`, `RelayClient`)
//! - `apps/bosund/src/local-relay.ts` (`upgradeAccount`)
//! - `packages/protocol/src/relay-auth.ts` (`relayAuthResponse`, `isRelayLoopback`)
//! - `crates/bosund/src/local_relay.rs` (`LocalAccountUpgradeRequest`, `UpgradeAccountFn`)

use futures_util::{SinkExt, StreamExt};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tracing::{debug, info, warn};

use crate::config::{load_or_create_config, read_config, save_config, BosunPaths};
use crate::crypto::{
    b64u, canonicalize, from_b64u_fixed, is_account_id, is_device_id, random_bytes,
    relay_auth_response, DeviceIdentity, DeviceRole, RelayAuthChallenge,
};
use crate::identity_ext::{
    entry_hash, is_blob_id, is_direct_id, is_terminal_envelope_id, join_request, open_grant,
    parse_checkpoint, parse_command_envelope, parse_device_entry, DeviceList, IdentityError,
    ListCheckpoint, MAX_DIRECT_BYTES, MAX_SAFE_INTEGER,
};
use crate::direct_lan::direct_relay_offer;
use crate::live_frames::Pace;
use crate::live_relay::{LiveRelay, LiveRelayEvent};
use crate::local_relay::{
    InProcessRelayClient, LocalAccountUpgradeRequest, LocalRelayBroker, UpgradeAccountFn,
};
use crate::protocol::{CommandEnvelope, MAX_ENVELOPE_BYTES, PROTOCOL_VERSION};
use crate::relay_backlog::Backlog;
use crate::relay::{BackoffSchedule, HEARTBEAT_INTERVAL, INITIAL_BACKOFF, MAX_BACKOFF};

/// Maximum relay URL length permitted on the wire (`local-relay.ts`: 2,048).
pub const MAX_RELAY_URL_BYTES: usize = 2_048;
/// Maximum device list pages read during pairing/upgrade (`pair-relay.ts`: 1,000).
pub const MAX_DEVICE_LIST_PAGES: usize = 1_000;
/// Maximum cumulative device list bytes read during pairing/upgrade (`pair-relay.ts`: 32 MiB).
pub const MAX_PAIR_LIST_BYTES: usize = 32 * 1024 * 1024;
/// Maximum entries accepted per `devs` page (`pair-relay.ts`: 200).
pub const MAX_DEVS_PAGE_ITEMS: usize = 200;
/// Default timeout for remote upgrade WebSocket/HTTP operations.
pub const DEFAULT_UPGRADE_RPC_TIMEOUT: Duration = Duration::from_secs(15);
/// Fast reconnect delay on WebSocket close code `1012` (service restart).
pub const RESTART_RECONNECT_DELAY: Duration = Duration::from_secs(1);
/// Default maximum blob file size migrated from `<home>/blobs` (64 MiB).
pub const MAX_MIGRATION_BLOB_BYTES: usize = 64 * 1024 * 1024;
/// Maximum tracked failover IDs in `DeviceDirectBridge` dedup ring.
const DIRECT_FAILOVER_DEDUP_CAP: usize = 256;

/// Alias for `local_relay::UpgradeAccountFn` for ergonomic wiring into `LocalRelayOptions`.
pub type UpgradeAccountHandler = UpgradeAccountFn;

// ---------------------------------------------------------------------------
// WHATWG-Compatible Relay URL & Origin Validation
// ---------------------------------------------------------------------------

/// Normalized WebSocket relay URL matching WHATWG `new URL(relayEndpoint(raw))`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRelayUrl {
    /// Lowercase `"wss"` or `"ws"`.
    pub scheme: String,
    /// Normalized lowercase ASCII hostname, canonical IPv4, or bracketed canonical IPv6 (`[::1]`).
    pub host: String,
    /// Non-default port (`443` stripped for `wss`, `80` stripped for `ws`).
    pub port: Option<u16>,
    /// Normalized absolute pathname (with `""` / `"/"` normalized to `"/ws"`).
    pub path: String,
}

impl ParsedRelayUrl {
    /// Returns the WHATWG URL `origin` (`ws[s]://{host}` or `ws[s]://{host}:{port}`).
    pub fn origin(&self) -> String {
        match self.port {
            Some(p) => format!("{}://{}:{p}", self.scheme, self.host),
            None => format!("{}://{}", self.scheme, self.host),
        }
    }

    /// Returns the canonical WebSocket endpoint URL (`{origin}{path}`).
    pub fn endpoint(&self) -> String {
        format!("{}{}", self.origin(), self.path)
    }

    /// Returns the corresponding HTTP(S) origin for blob PUT URL validation.
    pub fn http_origin(&self) -> String {
        let http_scheme = if self.scheme == "wss" { "https" } else { "http" };
        match self.port {
            Some(p) => format!("{http_scheme}://{}:{p}", self.host),
            None => format!("{http_scheme}://{}", self.host),
        }
    }

    /// Returns `true` if `self.host` is a loopback address (`localhost`, `[::1]`, or `127.0.0.0/8`).
    pub fn is_loopback(&self) -> bool {
        is_relay_loopback(&self.host)
    }

    /// Returns `(host, effective_port)` for TCP connections (`443` for `wss`, `80` for `ws`).
    pub fn host_and_effective_port(&self) -> (&str, u16) {
        let default_port = if self.scheme == "wss" { 443 } else { 80 };
        (&self.host, self.port.unwrap_or(default_port))
    }
}

/// Checks whether a normalized WHATWG URL hostname is loopback (`localhost`, `[::1]`, or `127.x.y.z`).
///
/// Matches `packages/protocol/src/relay-auth.ts:isRelayLoopback`.
pub fn is_relay_loopback(hostname: &str) -> bool {
    if hostname == "localhost" || hostname == "[::1]" {
        return true;
    }
    Ipv4Addr::from_str(hostname).is_ok_and(|addr| addr.octets()[0] == 127)
}

fn normalize_host(raw_host: &str) -> Result<String, IdentityError> {
    if raw_host.is_empty() {
        return Err(IdentityError::invalid("empty relay host"));
    }
    if raw_host.starts_with('[') {
        if !raw_host.ends_with(']') {
            return Err(IdentityError::invalid("unterminated IPv6 literal"));
        }
        let inner = &raw_host[1..raw_host.len() - 1];
        let ipv6 = Ipv6Addr::from_str(inner)
            .map_err(|_| IdentityError::invalid("invalid IPv6 relay host"))?;
        return Ok(format!("[{ipv6}]"));
    }
    if raw_host.contains('[') || raw_host.contains(']') || raw_host.contains(':') {
        return Err(IdentityError::invalid("invalid relay host syntax"));
    }
    let lower = raw_host.to_ascii_lowercase();
    if lower.len() > 253 {
        return Err(IdentityError::invalid("relay host too long"));
    }
    // Strict IPv4 detection when all characters are ASCII digits and dots.
    if lower.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        let ipv4 = Ipv4Addr::from_str(&lower)
            .map_err(|_| IdentityError::invalid("invalid IPv4 relay host"))?;
        return Ok(ipv4.to_string());
    }
    // Validate ASCII DNS hostname labels.
    if lower.starts_with('.') || lower.ends_with('.') || lower.contains("..") {
        return Err(IdentityError::invalid("malformed relay domain name"));
    }
    for label in lower.split('.') {
        if label.is_empty() || label.len() > 63 {
            return Err(IdentityError::invalid("malformed relay domain label"));
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return Err(IdentityError::invalid("malformed relay domain label"));
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return Err(IdentityError::invalid("invalid character in relay host"));
        }
    }
    Ok(lower)
}

fn normalize_path(raw_path: &str) -> Result<String, IdentityError> {
    if raw_path.is_empty() || raw_path == "/" {
        return Ok("/ws".to_owned());
    }
    if !raw_path.starts_with('/') {
        return Err(IdentityError::invalid("relay path must start with '/'"));
    }
    let trailing_slash = raw_path.ends_with('/');
    let mut segments: Vec<&str> = Vec::new();
    for seg in raw_path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        return Ok("/ws".to_owned());
    }
    let mut out = String::with_capacity(raw_path.len());
    for seg in segments {
        out.push('/');
        out.push_str(seg);
    }
    if trailing_slash {
        out.push('/');
    }
    Ok(out)
}

fn parse_authority_host_port(authority: &str, default_port: u16) -> Result<(String, Option<u16>), IdentityError> {
    if authority.is_empty() {
        return Err(IdentityError::invalid("missing relay host"));
    }
    if authority.contains('@') {
        return Err(IdentityError::invalid("relay URL must not contain userinfo"));
    }
    let (raw_host, raw_port) = if authority.starts_with('[') {
        let close = authority
            .find(']')
            .ok_or_else(|| IdentityError::invalid("unterminated IPv6 host"))?;
        let host_part = &authority[..=close];
        let rest = &authority[close + 1..];
        if rest.is_empty() {
            (host_part, None)
        } else if let Some(port_str) = rest.strip_prefix(':') {
            (host_part, Some(port_str))
        } else {
            return Err(IdentityError::invalid("unexpected characters after IPv6 host"));
        }
    } else if let Some(colon) = authority.rfind(':') {
        let host_part = &authority[..colon];
        let port_str = &authority[colon + 1..];
        if host_part.contains(':') {
            return Err(IdentityError::invalid("IPv6 host must be bracketed"));
        }
        (host_part, Some(port_str))
    } else {
        (authority, None)
    };

    let host = normalize_host(raw_host)?;
    let port = match raw_port {
        None | Some("") => None,
        Some(p_str) => {
            if !p_str.bytes().all(|b| b.is_ascii_digit()) {
                return Err(IdentityError::invalid("invalid relay port"));
            }
            let parsed = p_str
                .parse::<u16>()
                .map_err(|_| IdentityError::invalid("relay port out of range"))?;
            if parsed == 0 {
                return Err(IdentityError::invalid("relay port cannot be 0"));
            }
            if parsed == default_port {
                None
            } else {
                Some(parsed)
            }
        }
    };
    Ok((host, port))
}

/// Parses and validates a WebSocket relay URL strictly matching `localUpgradeRelay` + `relayEndpoint`.
///
/// Enforces:
/// - No leading/trailing whitespace, no control chars, no backslashes, length <= 2048
/// - Scheme must be `wss://` or loopback `ws://` (`localhost`, `[::1]`, `127.0.0.0/8`)
/// - No userinfo (`@`), no query (`?`), no fragment (`#`)
/// - WHATWG origin normalization (lowercased scheme/host, canonical IPv6, default ports 443/80 stripped)
/// - Default path `""` or `"/"` normalized to `"/ws"`
pub fn parse_relay_url(raw: &str) -> Result<ParsedRelayUrl, IdentityError> {
    if raw.is_empty() || raw.len() > MAX_RELAY_URL_BYTES || raw != raw.trim() {
        return Err(IdentityError::invalid("invalid account relay endpoint"));
    }
    if raw
        .bytes()
        .any(|b| b <= 0x1f || b == 0x7f || b == b' ' || b == b'\\')
    {
        return Err(IdentityError::invalid("invalid account relay endpoint"));
    }
    if raw.contains('?') || raw.contains('#') {
        return Err(IdentityError::invalid("invalid account relay endpoint"));
    }

    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        return Err(IdentityError::invalid("invalid account relay endpoint"));
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "wss" => 443u16,
        "ws" => 80u16,
        _ => return Err(IdentityError::invalid("invalid account relay endpoint")),
    };

    let (authority, raw_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    let (host, port) = parse_authority_host_port(authority, default_port)?;

    if scheme == "ws" && !is_relay_loopback(&host) {
        return Err(IdentityError::invalid(
            "relay URL must be wss:// or loopback ws://",
        ));
    }

    let path = normalize_path(raw_path)?;
    Ok(ParsedRelayUrl {
        scheme,
        host,
        port,
        path,
    })
}

/// Normalizes a WebSocket relay URL (`wss://host` and `wss://host/` -> `wss://host/ws`).
///
/// Matches `apps/bosund/src/relay-client.ts:relayEndpoint`.
pub fn relay_endpoint(raw: &str) -> Result<String, IdentityError> {
    Ok(parse_relay_url(raw)?.endpoint())
}

/// Validates and canonicalizes a target remote relay URL for `local_upgrade_account`.
///
/// Matches `apps/bosund/src/local-account-upgrade.ts:localUpgradeRelay`.
pub fn local_upgrade_relay(raw: &str) -> Result<String, IdentityError> {
    Ok(parse_relay_url(raw)?.endpoint())
}

/// Computes the exact WHATWG URL `origin` expected in a relay `challenge.relay` field.
///
/// Matches `new URL(endpoint).origin` in `packages/protocol/src/relay-auth.ts:relayAuthResponse`.
pub fn expected_origin(relay_url: &str) -> Result<String, IdentityError> {
    Ok(parse_relay_url(relay_url)?.origin())
}

/// Validates a wire `challenge` frame against `expected_relay_origin` before signing (§11.10).
///
/// Matches `packages/protocol/src/relay-auth.ts:relayAuthResponse` strict challenge validation:
/// - `v == 0`, `t == "challenge"`
/// - `nonce` is canonical 32-byte unpadded base64url
/// - `relay == expected_relay_origin`
/// - `at` is a non-negative integer `<= MAX_SAFE_INTEGER`
pub fn validate_relay_challenge(
    msg: &Value,
    expected_relay_origin: &str,
) -> Result<RelayAuthChallenge, IdentityError> {
    let Some(map) = msg.as_object() else {
        return Err(IdentityError::invalid("invalid relay challenge"));
    };
    if map.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION))
        || map.get("t").and_then(Value::as_str) != Some("challenge")
    {
        return Err(IdentityError::invalid("invalid relay challenge"));
    }
    let Some(nonce) = map.get("nonce").and_then(Value::as_str) else {
        return Err(IdentityError::invalid("invalid relay challenge"));
    };
    from_b64u_fixed::<32>(nonce)
        .map_err(|_| IdentityError::invalid("invalid relay challenge nonce"))?;
    let Some(relay) = map.get("relay").and_then(Value::as_str) else {
        return Err(IdentityError::invalid("invalid relay challenge"));
    };
    if relay != expected_relay_origin {
        return Err(IdentityError::invalid(format!(
            "relay challenge origin mismatch: expected {expected_relay_origin}, got {relay}"
        )));
    }
    let Some(at_u64) = map.get("at").and_then(Value::as_u64) else {
        return Err(IdentityError::invalid("invalid relay challenge timestamp"));
    };
    if at_u64 > MAX_SAFE_INTEGER {
        return Err(IdentityError::invalid("invalid relay challenge timestamp"));
    }
    Ok(RelayAuthChallenge {
        nonce: nonce.to_owned(),
        relay: relay.to_owned(),
        at: at_u64 as i64,
    })
}

fn static_protocol_code(code: &str) -> &'static str {
    match code {
        "invalid" => "invalid",
        "invalid_json" => "invalid_json",
        "unsupported_version" => "unsupported_version",
        "unauthorized" => "unauthorized",
        "revoked" => "revoked",
        "revoked_device" => "revoked_device",
        "wrong_account" => "wrong_account",
        "wrong_instance" => "wrong_instance",
        "wrong_device" => "wrong_device",
        "wrong_author" => "wrong_author",
        "wrong_recipient" => "wrong_recipient",
        "author_mismatch" => "author_mismatch",
        "from_mismatch" => "from_mismatch",
        "not_client" => "not_client",
        "not_machine" => "not_machine",
        "not_writer" => "not_writer",
        "unknown_device" => "unknown_device",
        "unknown_author" => "unknown_author",
        "unknown_key" => "unknown_key",
        "unknown_thread" => "unknown_thread",
        "missing_key" => "missing_key",
        "missing_checkpoint" => "missing_checkpoint",
        "bad_add" => "bad_add",
        "bad_genesis" => "bad_genesis",
        "bad_proof" => "bad_proof",
        "bad_signature" => "bad_signature",
        "bad_device_id" => "bad_device_id",
        "bad_thread_id" => "bad_thread_id",
        "duplicate_device" => "duplicate_device",
        "already_paired" => "already_paired",
        "seq_conflict" => "seq_conflict",
        "prev_mismatch" => "prev_mismatch",
        "epoch_mismatch" => "epoch_mismatch",
        "epoch_closed" => "epoch_closed",
        "stale" => "stale",
        "stale_key" => "stale_key",
        "stale_recovery_generation" => "stale_recovery_generation",
        "conflict" => "conflict",
        "superseded" => "superseded",
        "key_conflict" => "key_conflict",
        "fork" => "fork",
        "rollback" => "rollback",
        "list_behind" => "list_behind",
        "pair_limit" => "pair_limit",
        "busy" => "busy",
        "rv_busy" => "rv_busy",
        "timeout" => "timeout",
        "local_unavailable" => "local_unavailable",
        "direct_unavailable" => "direct_unavailable",
        "rate_limited" => "rate_limited",
        "quota" => "quota",
        "too_large" => "too_large",
        "not_found" => "not_found",
        "blob_missing" => "blob_missing",
        "thread_deleted" => "thread_deleted",
        "decrypt_failed" => "decrypt_failed",
        "recovery_upgrade_required" => "recovery_upgrade_required",
        "rotation_limit" => "rotation_limit",
        "not_ready" => "not_ready",
        "device_required" => "device_required",
        "unsupported_on_relay" => "unsupported_on_relay",
        _ => "local_unavailable",
    }
}

// ---------------------------------------------------------------------------
// Authenticated One-Shot Remote Upgrade Socket (`withPairDevice` equivalent)
// ---------------------------------------------------------------------------

pub(crate) struct RemoteUpgradeSocket<S = MaybeTlsStream<TcpStream>> {
    parsed: ParsedRelayUrl,
    stream: WebSocketStream<S>,
    timeout: Duration,
    next_rpc_id: u64,
}

impl RemoteUpgradeSocket<MaybeTlsStream<TcpStream>> {
    pub(crate) async fn connect(
        relay_url: &str,
        account: &str,
        device: &DeviceIdentity,
        timeout: Duration,
    ) -> Result<Self, IdentityError> {
        let parsed = parse_relay_url(relay_url)?;
        let endpoint = parsed.endpoint();
        let (stream, _) = tokio::time::timeout(timeout, tokio_tungstenite::connect_async(&endpoint))
            .await
            .map_err(|_| IdentityError::new("timeout", "timed out connecting to remote relay"))?
            .map_err(|e| {
                IdentityError::new(
                    "local_unavailable",
                    format!("failed connecting to remote relay: {e}"),
                )
            })?;
        Self::handshake_on_stream(stream, parsed, account, device, timeout).await
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> RemoteUpgradeSocket<S> {
    async fn handshake_on_stream(
        mut stream: WebSocketStream<S>,
        parsed: ParsedRelayUrl,
        account: &str,
        device: &DeviceIdentity,
        timeout: Duration,
    ) -> Result<Self, IdentityError> {

        let hello = json!({
            "v": PROTOCOL_VERSION,
            "t": "hello",
            "account": account,
            "device": device.device,
            "mode": "device",
        });
        Self::send_raw_on(&mut stream, timeout, hello.to_string()).await?;

        let challenge_val = Self::recv_json_on(&mut stream, timeout).await?;
        if challenge_val.get("t").and_then(Value::as_str) == Some("error") {
            let code = challenge_val
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("unauthorized");
            let _ = stream.close(None).await;
            return Err(IdentityError::new(
                static_protocol_code(code),
                format!("remote relay rejected hello: {code}"),
            ));
        }
        let challenge = match validate_relay_challenge(&challenge_val, &parsed.origin()) {
            Ok(ch) => ch,
            Err(err) => {
                let _ = stream
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::from(4000u16),
                        reason: Cow::Borrowed("invalid relay challenge"),
                    })))
                    .await;
                return Err(err);
            }
        };
        let auth = relay_auth_response(account, device, &challenge)?;
        let auth_text = serde_json::to_string(&auth)?;
        Self::send_raw_on(&mut stream, timeout, auth_text).await?;

        let welcome = Self::recv_json_on(&mut stream, timeout).await?;
        if welcome.get("t").and_then(Value::as_str) == Some("error") {
            let code = welcome
                .get("code")
                .and_then(Value::as_str)
                .unwrap_or("unauthorized");
            let _ = stream.close(None).await;
            return Err(IdentityError::new(
                static_protocol_code(code),
                format!("remote relay rejected auth: {code}"),
            ));
        }
        if welcome.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION))
            || welcome.get("t").and_then(Value::as_str) != Some("welcome")
            || welcome.get("device").and_then(Value::as_str) != Some(device.device.as_str())
        {
            let _ = stream.close(None).await;
            return Err(IdentityError::new(
                "unauthorized",
                "relay did not authenticate the joining device",
            ));
        }

        Ok(Self {
            parsed,
            stream,
            timeout,
            next_rpc_id: 1,
        })
    }

    async fn send_raw_on(
        stream: &mut WebSocketStream<S>,
        timeout: Duration,
        text: String,
    ) -> Result<(), IdentityError> {
        if text.len() > MAX_ENVELOPE_BYTES {
            return Err(IdentityError::new("too_large", "outbound frame too large"));
        }
        tokio::time::timeout(timeout, stream.send(Message::Text(text)))
            .await
            .map_err(|_| IdentityError::new("timeout", "remote relay send timed out"))?
            .map_err(|e| {
                IdentityError::new("local_unavailable", format!("remote relay send failed: {e}"))
            })
    }

    async fn recv_json_on(
        stream: &mut WebSocketStream<S>,
        timeout: Duration,
    ) -> Result<Value, IdentityError> {
        loop {
            let next = tokio::time::timeout(timeout, stream.next())
                .await
                .map_err(|_| IdentityError::new("timeout", "remote relay receive timed out"))?;
            match next {
                Some(Ok(Message::Text(text))) => {
                    if text.len() > MAX_ENVELOPE_BYTES {
                        return Err(IdentityError::new(
                            "too_large",
                            "remote relay frame exceeds limit",
                        ));
                    }
                    let val: Value = serde_json::from_str(&text)
                        .map_err(|_| IdentityError::invalid("remote relay sent invalid JSON"))?;
                    if !val.is_object() {
                        return Err(IdentityError::invalid("remote relay sent non-object frame"));
                    }
                    return Ok(val);
                }
                Some(Ok(Message::Ping(payload))) => {
                    let _ = stream.send(Message::Pong(payload)).await;
                }
                Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Close(frame))) => {
                    let code = frame.as_ref().map(|f| u16::from(f.code));
                    if code == Some(4403) && frame.as_ref().is_some_and(|f| f.reason == "revoked") {
                        return Err(IdentityError::new("revoked", "the account removed this device"));
                    }
                    if matches!(code, Some(4401 | 4403)) {
                        return Err(IdentityError::new(
                            "unauthorized",
                            "remote relay closed connection (unauthorized)",
                        ));
                    }
                    return Err(IdentityError::new(
                        "local_unavailable",
                        "remote relay closed connection",
                    ));
                }
                Some(Ok(Message::Binary(_))) | Some(Ok(Message::Frame(_))) => {
                    return Err(IdentityError::invalid("unexpected binary frame from relay"));
                }
                Some(Err(e)) => {
                    return Err(IdentityError::new(
                        "local_unavailable",
                        format!("remote relay read error: {e}"),
                    ));
                }
                None => {
                    return Err(IdentityError::new(
                        "local_unavailable",
                        "remote relay disconnected unexpectedly",
                    ));
                }
            }
        }
    }

    /// How long the next calls wait. The relay pings an idle connection every 20 seconds.
    pub(crate) fn set_timeout(&mut self, timeout: Duration) {
        self.timeout = timeout;
    }

    pub(crate) async fn receive(&mut self) -> Result<Value, IdentityError> {
        Self::recv_json_on(&mut self.stream, self.timeout).await
    }

    pub(crate) async fn send_json(&mut self, value: &Value) -> Result<(), IdentityError> {
        let text = serde_json::to_string(value)?;
        Self::send_raw_on(&mut self.stream, self.timeout, text).await
    }

    async fn send_raw(&mut self, text: String) -> Result<(), IdentityError> {
        Self::send_raw_on(&mut self.stream, self.timeout, text).await
    }

    /// Reads until a message whose `t` is in `types` arrives, discarding unsolicited traffic
    /// (such as `mailbox_end`, `presence`, `cmd`), matching `pair-relay.ts:withPairDevice`.
    pub(crate) async fn receive_types(&mut self, types: &[&str]) -> Result<Value, IdentityError> {
        loop {
            let msg = Self::recv_json_on(&mut self.stream, self.timeout).await?;
            if let Some(t) = msg.get("t").and_then(Value::as_str) {
                if types.contains(&t) {
                    return Ok(msg);
                }
            }
        }
    }

    /// Sends a WebSocket Ping barrier and waits until `meta_stored`, `error`/`meta_rejected`,
    /// or matching `Pong` confirms the server processed the preceding `meta` frame.
    async fn wait_meta_ack_or_pong(&mut self, thread: &str) -> Result<(), IdentityError> {
        let tag = format!("meta-barrier-{}", self.next_id());
        let ping_bytes = tag.into_bytes();
        tokio::time::timeout(self.timeout, self.stream.send(Message::Ping(ping_bytes.clone())))
            .await
            .map_err(|_| IdentityError::new("timeout", "meta barrier ping timed out"))?
            .map_err(|e| {
                IdentityError::new("local_unavailable", format!("meta barrier send failed: {e}"))
            })?;
        loop {
            let next = tokio::time::timeout(self.timeout, self.stream.next())
                .await
                .map_err(|_| IdentityError::new("timeout", "meta ack timed out"))?;
            match next {
                Some(Ok(Message::Pong(p))) if p == ping_bytes => return Ok(()),
                Some(Ok(Message::Pong(_))) => {}
                Some(Ok(Message::Ping(p))) => {
                    let _ = self.stream.send(Message::Pong(p)).await;
                }
                Some(Ok(Message::Text(text))) => {
                    let Ok(val) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    match val.get("t").and_then(Value::as_str).unwrap_or_default() {
                        "meta_stored"
                            if val.get("thread").and_then(Value::as_str) == Some(thread) =>
                        {
                            return Ok(());
                        }
                        "meta_rejected" => {
                            let reason = val
                                .get("reason")
                                .and_then(Value::as_str)
                                .unwrap_or("invalid");
                            return Err(IdentityError::new(
                                static_protocol_code(reason),
                                format!("remote relay rejected meta: {reason}"),
                            ));
                        }
                        "error" | "rejected" => {
                            let code = val
                                .get("code")
                                .and_then(Value::as_str)
                                .unwrap_or("invalid");
                            return Err(IdentityError::new(
                                static_protocol_code(code),
                                format!("remote relay rejected meta: {code}"),
                            ));
                        }
                        _ => {}
                    }
                }
                Some(Ok(Message::Close(_))) | None => {
                    return Err(IdentityError::new(
                        "local_unavailable",
                        "remote relay closed during meta upload",
                    ));
                }
                Some(Err(e)) => {
                    return Err(IdentityError::new(
                        "local_unavailable",
                        format!("remote relay read error during meta upload: {e}"),
                    ));
                }
                _ => {}
            }
        }
    }

    fn next_id(&mut self) -> u64 {
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        id
    }

    pub(crate) async fn close(mut self) {
        let _ = self.stream.close(None).await;
    }
}

/// Paginates and cryptographically verifies the remote account's `DeviceList` against `trusted`.
///
/// Exact Rust port of `apps/bosund/src/pair-relay.ts:readPairDeviceList`.
pub async fn read_pair_device_list(
    relay_url: &str,
    account: &str,
    device: &DeviceIdentity,
    trusted: &ListCheckpoint,
    timeout: Duration,
) -> Result<DeviceList, IdentityError> {
    if !is_account_id(account) {
        return Err(IdentityError::invalid("invalid account id"));
    }
    if trusted.account != account {
        return Err(IdentityError::new(
            "wrong_account",
            "checkpoint is for another account",
        ));
    }

    let mut socket = RemoteUpgradeSocket::connect(relay_url, account, device, timeout).await?;
    let res = read_pair_device_list_on(&mut socket, account, trusted).await;
    socket.close().await;
    res
}

pub(crate) async fn read_pair_device_list_on<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut RemoteUpgradeSocket<S>,
    account: &str,
    trusted: &ListCheckpoint,
) -> Result<DeviceList, IdentityError> {
    let mut list = DeviceList::new(account)?;
    let mut bytes: usize = 0;

    for _page in 0..MAX_DEVICE_LIST_PAGES {
        let after = list.entries().len() as u64;
        socket
            .send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "devs",
                "account": account,
                "after": after,
            }))
            .await?;

        loop {
            let msg = socket.receive_types(&["dev", "devs_end"]).await?;
            let length = list.entries().len() as u64;
            if msg.get("t").and_then(Value::as_str) == Some("dev")
                && msg.get("account").and_then(Value::as_str) == Some(account)
                && msg.get("seq").and_then(Value::as_u64) == Some(length + 1)
                && (length - after) < MAX_DEVS_PAGE_ITEMS as u64
            {
                let encoded = serde_json::to_string(&msg)?;
                bytes = bytes.saturating_add(encoded.len());
                if bytes > MAX_PAIR_LIST_BYTES {
                    return Err(IdentityError::new(
                        "pair_limit",
                        "device list is too large for pairing",
                    ));
                }
                list.append(&msg)?;
                if list.entries().len() as u64 == trusted.seq {
                    list.check_trusted(trusted)?;
                }
                continue;
            }

            let valid_end = msg.get("t").and_then(Value::as_str) == Some("devs_end")
                && msg.get("account").and_then(Value::as_str) == Some(account)
                && msg.get("after").and_then(Value::as_u64) == Some(after)
                && msg.get("count").and_then(Value::as_u64) == Some(length - after)
                && msg.get("next").and_then(Value::as_u64) == Some(length)
                && msg.get("more").and_then(Value::as_bool).is_some();
            let more = msg.get("more").and_then(Value::as_bool).unwrap_or(false);
            if !valid_end || (more && length == after) {
                return Err(IdentityError::invalid(
                    "invalid device list page during pairing",
                ));
            }
            if !more {
                list.check_trusted(trusted)?;
                let head = list.checkpoint()?;
                let reported_seq = msg
                    .get("head")
                    .and_then(|h| h.get("seq"))
                    .and_then(Value::as_u64);
                let reported_hash = msg
                    .get("head")
                    .and_then(|h| h.get("hash"))
                    .and_then(Value::as_str);
                if reported_seq != Some(head.seq) || reported_hash != Some(head.hash.as_str()) {
                    return Err(IdentityError::invalid(
                        "device list page does not match its reported head",
                    ));
                }
                return Ok(list);
            }
            break;
        }
    }
    Err(IdentityError::new(
        "pair_limit",
        "device list page limit reached during pairing",
    ))
}

/// Verifies that the remote relay holds a valid, decryptable grant for the active account key
/// addressed to `machine`.
///
/// Exact Rust port of `apps/bosund/src/local-account-upgrade.ts:requireAccountGrant`.
pub async fn require_account_grant(
    relay_url: &str,
    list: &DeviceList,
    machine: &DeviceIdentity,
    timeout: Duration,
) -> Result<(), IdentityError> {
    let account = list.account().to_owned();
    let mut socket = RemoteUpgradeSocket::connect(relay_url, &account, machine, timeout).await?;
    let res = require_account_grant_on(&mut socket, list, machine).await;
    socket.close().await;
    res
}

async fn require_account_grant_on<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut RemoteUpgradeSocket<S>,
    list: &DeviceList,
    machine: &DeviceIdentity,
) -> Result<(), IdentityError> {
    let key = list
        .account_key_for_publication(false)
        .ok_or_else(|| IdentityError::new("missing_key", "account key is not active"))?
        .to_owned();
    let account = list.account();

    let mut after: u64 = 0;
    for _page in 0..MAX_DEVICE_LIST_PAGES {
        socket
            .send_json(&json!({
                "v": PROTOCOL_VERSION,
                "t": "grants",
                "to": machine.device,
                "scope": account,
                "after": after,
            }))
            .await?;
        loop {
            let msg = socket.receive_types(&["grant", "grants_end"]).await?;
            if msg.get("t").and_then(Value::as_str) == Some("grant") {
                if msg.get("key").and_then(Value::as_str) != Some(key.as_str())
                    || msg.get("scope").and_then(Value::as_str) != Some(account)
                    || msg.get("to").and_then(Value::as_str) != Some(machine.device.as_str())
                {
                    continue;
                }
                let mut opened = open_grant(&msg, list, machine)?;
                opened.secret.fill(0);
                return Ok(());
            }
            let more = msg.get("more").and_then(Value::as_bool);
            if msg.get("to").and_then(Value::as_str) != Some(machine.device.as_str())
                || msg.get("scope").and_then(Value::as_str) != Some(account)
                || more.is_none()
            {
                return Err(IdentityError::invalid("invalid account grant page"));
            }
            if !more.unwrap() {
                return Err(IdentityError::new(
                    "missing_key",
                    "machine did not receive its account key",
                ));
            }
            let next = msg.get("next").and_then(Value::as_u64);
            match next {
                Some(n) if n <= MAX_SAFE_INTEGER && n > after => {
                    after = n;
                    break;
                }
                _ => {
                    return Err(IdentityError::invalid(
                        "account grant page made no progress",
                    ));
                }
            }
        }
    }
    Err(IdentityError::new(
        "pair_limit",
        "account grant page limit reached",
    ))
}

// ---------------------------------------------------------------------------
// Local-to-Remote Data Migration (dev, grant, acct, disc, blobs, rec, meta, thread_deleted)
// ---------------------------------------------------------------------------

/// Upgraded envelopes and encrypted blobs to synchronize to the remote relay during upgrade.
#[derive(Debug, Clone, Default)]
pub struct LocalMigrationBundle {
    pub devs: Vec<Value>,
    pub grants: Vec<Value>,
    pub accts: Vec<Value>,
    pub discs: Vec<Value>,
    pub records: Vec<Value>,
    pub metas: Vec<Value>,
    pub deletions: Vec<Value>,
    pub blobs: Vec<(String, Vec<u8>)>,
}

impl LocalMigrationBundle {
    pub fn is_empty(&self) -> bool {
        self.devs.is_empty()
            && self.grants.is_empty()
            && self.accts.is_empty()
            && self.discs.is_empty()
            && self.records.is_empty()
            && self.metas.is_empty()
            && self.deletions.is_empty()
            && self.blobs.is_empty()
    }

    pub fn merge_from(&mut self, mut other: LocalMigrationBundle) {
        self.devs.append(&mut other.devs);
        self.grants.append(&mut other.grants);
        self.accts.append(&mut other.accts);
        self.discs.append(&mut other.discs);
        self.records.append(&mut other.records);
        self.metas.append(&mut other.metas);
        self.deletions.append(&mut other.deletions);
        let mut seen_blobs: HashSet<String> = self.blobs.iter().map(|(id, _)| id.clone()).collect();
        for (id, bytes) in other.blobs {
            if seen_blobs.insert(id.clone()) {
                self.blobs.push((id, bytes));
            }
        }
    }
}

/// Summary of items migrated to the remote relay during `local_upgrade_account`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MigrationReport {
    pub devs_uploaded: usize,
    pub grants_uploaded: usize,
    pub accts_uploaded: usize,
    pub discs_uploaded: usize,
    pub records_uploaded: usize,
    pub metas_uploaded: usize,
    pub deletions_uploaded: usize,
    pub blobs_uploaded: usize,
    pub blobs_existed: usize,
}

/// Collects any staged envelopes for `target_account` from `<home>/local-relay.db` and encrypted
/// blob files from `<home>/blobs/*.enc`.
pub fn collect_local_migration_bundle(
    home: &Path,
    target_account: &str,
    include_blobs_when_no_rows: bool,
) -> Result<LocalMigrationBundle, IdentityError> {
    if !is_account_id(target_account) {
        return Err(IdentityError::invalid("invalid target account id"));
    }
    let mut bundle = LocalMigrationBundle::default();
    let db_path = home.join("local-relay.db");
    if db_path.exists() {
        let db = Connection::open(&db_path)
            .map_err(|e| IdentityError::invalid(format!("open local-relay.db failed: {e}")))?;
        let _ = db.execute_batch("PRAGMA busy_timeout = 5000;");

        let read_json_col = |sql: &str| -> Vec<Value> {
            let Ok(mut stmt) = db.prepare(sql) else {
                return Vec::new();
            };
            let Ok(rows) = stmt.query_map([target_account], |r| r.get::<_, String>(0)) else {
                return Vec::new();
            };
            rows.filter_map(Result::ok)
                .filter_map(|s| serde_json::from_str::<Value>(&s).ok())
                .collect()
        };

        bundle.devs = read_json_col(
            "SELECT envelope FROM local_relay_devs WHERE account = ?1 ORDER BY seq ASC",
        );
        bundle.grants = read_json_col(
            "SELECT envelope FROM local_relay_grants WHERE account = ?1 ORDER BY n ASC",
        );
        bundle.accts = read_json_col(
            "SELECT envelope FROM local_relay_accts WHERE account = ?1 ORDER BY cursor ASC",
        );
        bundle.discs = read_json_col(
            "SELECT envelope FROM local_relay_discs WHERE account = ?1 ORDER BY author ASC",
        );
        bundle.records = read_json_col(
            "SELECT envelope FROM local_relay_records WHERE account = ?1 ORDER BY thread ASC, epoch ASC, seq ASC",
        );
        bundle.metas = read_json_col(
            "SELECT envelope FROM local_relay_meta WHERE account = ?1 ORDER BY thread ASC, seq ASC",
        );
        bundle.deletions = read_json_col(
            "SELECT marker FROM local_relay_deleted WHERE account = ?1 ORDER BY position ASC",
        );
    }

    let has_rows = !bundle.is_empty();
    if has_rows || include_blobs_when_no_rows {
        let blobs_dir = home.join("blobs");
        if let Ok(entries) = fs::read_dir(&blobs_dir) {
            let mut blob_files: Vec<(String, std::path::PathBuf)> = entries
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let name = entry.file_name().to_str()?.to_owned();
                    let blob_id = name.strip_suffix(".enc")?.to_owned();
                    if is_blob_id(&blob_id) {
                        Some((blob_id, entry.path()))
                    } else {
                        None
                    }
                })
                .collect();
            blob_files.sort_by(|a, b| a.0.cmp(&b.0));
            for (blob_id, path) in blob_files {
                let Ok(meta) = fs::metadata(&path) else {
                    continue;
                };
                let len = meta.len() as usize;
                if len == 0 || len > MAX_MIGRATION_BLOB_BYTES {
                    continue;
                }
                if let Ok(bytes) = fs::read(&path) {
                    bundle.blobs.push((blob_id, bytes));
                }
            }
        }
    }

    Ok(bundle)
}

fn validate_blob_upload_url(
    raw_url: &str,
    expected_relay: &ParsedRelayUrl,
    blob_id: &str,
) -> Result<(String, String, u16, String), IdentityError> {
    if raw_url.is_empty()
        || raw_url.len() > MAX_RELAY_URL_BYTES
        || raw_url != raw_url.trim()
        || raw_url
            .bytes()
            .any(|b| b <= 0x1f || b == 0x7f || b == b' ' || b == b'\\')
        || raw_url.contains('?')
        || raw_url.contains('#')
    {
        return Err(IdentityError::invalid("invalid blob upload URL"));
    }
    let Some((raw_scheme, rest)) = raw_url.split_once("://") else {
        return Err(IdentityError::invalid("invalid blob upload URL"));
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    let expected_scheme = if expected_relay.scheme == "wss" {
        "https"
    } else {
        "http"
    };
    if scheme != expected_scheme {
        return Err(IdentityError::invalid("blob upload URL scheme mismatch"));
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => return Err(IdentityError::invalid("blob upload URL missing path")),
    };
    let (host, port) = parse_authority_host_port(authority, default_port)?;
    let origin = match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    };
    if origin != expected_relay.http_origin() {
        return Err(IdentityError::invalid("blob upload URL origin mismatch"));
    }
    let expected_path = format!("/v0/blobs/{blob_id}");
    if path != expected_path {
        return Err(IdentityError::invalid("blob upload URL path mismatch"));
    }
    let effective_port = port.unwrap_or(default_port);
    let host_header = match port {
        Some(p) => format!("{host}:{p}"),
        None => host.clone(),
    };
    Ok((scheme, host, effective_port, format!("{host_header}\n{path}")))
}

async fn upload_blob_http_put(
    raw_url: &str,
    expected_relay: &ParsedRelayUrl,
    blob_id: &str,
    ticket: &str,
    ciphertext: &[u8],
    timeout: Duration,
) -> Result<(), IdentityError> {
    if !is_blob_id(blob_id) || ticket.is_empty() || ticket.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return Err(IdentityError::invalid("invalid blob upload parameters"));
    }
    let (scheme, host, port, host_and_path) =
        validate_blob_upload_url(raw_url, expected_relay, blob_id)?;
    let (host_header, path) = host_and_path
        .split_once('\n')
        .ok_or_else(|| IdentityError::invalid("invalid blob upload path"))?;

    if scheme == "http" {
        if !is_relay_loopback(&host) {
            return Err(IdentityError::invalid(
                "insecure HTTP blob upload is only permitted on loopback",
            ));
        }
        let addr = format!("{host}:{port}");
        let mut stream = tokio::time::timeout(timeout, TcpStream::connect(&addr))
            .await
            .map_err(|_| IdentityError::new("timeout", "blob PUT connect timed out"))?
            .map_err(|e| {
                IdentityError::new("local_unavailable", format!("blob PUT connect failed: {e}"))
            })?;

        let header = format!(
            "PUT {path} HTTP/1.1\r\n\
             Host: {host_header}\r\n\
             Authorization: Bosun-Ticket {ticket}\r\n\
             Content-Type: application/octet-stream\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\
             \r\n",
            ciphertext.len()
        );
        tokio::time::timeout(timeout, async {
            stream.write_all(header.as_bytes()).await?;
            stream.write_all(ciphertext).await?;
            stream.flush().await
        })
        .await
        .map_err(|_| IdentityError::new("timeout", "blob PUT write timed out"))?
        .map_err(|e| {
            IdentityError::new("local_unavailable", format!("blob PUT write failed: {e}"))
        })?;

        let mut resp_buf = Vec::with_capacity(512);
        let mut chunk = [0u8; 512];
        tokio::time::timeout(timeout, async {
            loop {
                let n = stream.read(&mut chunk).await?;
                if n == 0 {
                    break;
                }
                resp_buf.extend_from_slice(&chunk[..n]);
                if resp_buf.windows(4).any(|w| w == b"\r\n\r\n") || resp_buf.len() >= 4096 {
                    break;
                }
            }
            Ok::<(), std::io::Error>(())
        })
        .await
        .map_err(|_| IdentityError::new("timeout", "blob PUT response timed out"))?
        .map_err(|e| {
            IdentityError::new("local_unavailable", format!("blob PUT read failed: {e}"))
        })?;

        let status_line = std::str::from_utf8(&resp_buf)
            .ok()
            .and_then(|s| s.lines().next())
            .unwrap_or("");
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        if matches!(status_code, 200 | 201 | 204) {
            return Ok(());
        }
        return Err(IdentityError::new(
            "local_unavailable",
            format!("blob PUT failed with HTTP {status_code}"),
        ));
    }

    // HTTPS PUT via system curl with secrets passed solely via stdin config (`-K -`) and a 0600
    // temporary body file, preventing any ticket or URL leakage in process arguments.
    let tmp_path = std::env::temp_dir().join(format!(
        "bosun-blob-{}-{}.tmp",
        blob_id,
        b64u(&random_bytes::<8>())
    ));
    struct TmpGuard(std::path::PathBuf);
    impl Drop for TmpGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    {
        let mut open = OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        let mut file = open
            .open(&tmp_path)
            .map_err(|e| IdentityError::invalid(format!("temp blob file failed: {e}")))?;
        file.write_all(ciphertext)
            .map_err(|e| IdentityError::invalid(format!("temp blob write failed: {e}")))?;
    }
    let _guard = TmpGuard(tmp_path.clone());

    let mut child = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "--proto",
            "=https",
            "--max-redirs",
            "0",
            "--connect-timeout",
            "15",
            "--max-time",
            &timeout.as_secs().max(5).to_string(),
            "-X",
            "PUT",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            "--data-binary",
        ])
        .arg(format!("@{}", tmp_path.display()))
        .args(["-K", "-"])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| IdentityError::new("local_unavailable", format!("curl spawn failed: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        let cfg = format!(
            "url = \"{raw_url}\"\nheader = \"Authorization: Bosun-Ticket {ticket}\"\nheader = \"Content-Type: application/octet-stream\"\n"
        );
        let _ = stdin.write_all(cfg.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| IdentityError::new("timeout", "HTTPS blob PUT timed out"))?
        .map_err(|e| IdentityError::new("local_unavailable", format!("curl failed: {e}")))?;

    let status_code = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u16>()
        .unwrap_or(0);
    if output.status.success() && matches!(status_code, 200 | 201 | 204) {
        return Ok(());
    }
    Err(IdentityError::new(
        "local_unavailable",
        format!("HTTPS blob PUT failed with HTTP {status_code}"),
    ))
}

/// Uploads upgraded device-list entries, grants, account settings, discovery, encrypted blobs
/// (`blob_put` -> PUT -> `blob_commit`), records, metadata, and deletion markers to the remote relay.
pub async fn migrate_local_state_to_remote(
    relay_url: &str,
    account: &str,
    machine: &DeviceIdentity,
    bundle: &LocalMigrationBundle,
    timeout: Duration,
) -> Result<MigrationReport, IdentityError> {
    if bundle.is_empty() {
        return Ok(MigrationReport::default());
    }
    let mut socket = RemoteUpgradeSocket::connect(relay_url, account, machine, timeout).await?;
    let res = migrate_local_state_on(&mut socket, account, bundle, timeout).await;
    socket.close().await;
    res
}

async fn migrate_local_state_on<S: AsyncRead + AsyncWrite + Unpin>(
    socket: &mut RemoteUpgradeSocket<S>,
    account: &str,
    bundle: &LocalMigrationBundle,
    timeout: Duration,
) -> Result<MigrationReport, IdentityError> {
    let mut report = MigrationReport::default();
    if bundle.is_empty() {
        return Ok(report);
    }
    {
        // 1. Upgraded DeviceList entries (`dev`)
        for dev in &bundle.devs {
            let parsed = parse_device_entry(dev)?;
            if parsed.account != account {
                return Err(IdentityError::new(
                    "wrong_account",
                    "migration dev entry belongs to another account",
                ));
            }
            socket.send_raw(canonicalize(dev)?).await?;
            let reply = socket
                .receive_types(&["dev_appended", "rejected", "error"])
                .await?;
            match reply.get("t").and_then(Value::as_str).unwrap_or_default() {
                "dev_appended" => report.devs_uploaded += 1,
                "rejected" if reply.get("code").and_then(Value::as_str) == Some("seq_conflict") => {
                    // Already appended on remote relay (idempotent retry).
                }
                _ => {
                    let code = reply
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("invalid");
                    return Err(IdentityError::new(
                        static_protocol_code(code),
                        format!("remote relay rejected dev seq {}: {code}", parsed.seq),
                    ));
                }
            }
        }

        // 2. Grants (`grant`)
        for grant in &bundle.grants {
            socket.send_raw(serde_json::to_string(grant)?).await?;
            let reply = socket
                .receive_types(&["granted", "rejected", "error"])
                .await?;
            if reply.get("t").and_then(Value::as_str) == Some("granted") {
                report.grants_uploaded += 1;
            } else {
                let code = reply
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("invalid");
                return Err(IdentityError::new(
                    static_protocol_code(code),
                    format!("remote relay rejected grant: {code}"),
                ));
            }
        }

        // 3. Account settings (`acct`)
        for acct in &bundle.accts {
            socket.send_raw(serde_json::to_string(acct)?).await?;
            let reply = socket
                .receive_types(&["acct_stored", "rejected", "error"])
                .await?;
            match reply.get("t").and_then(Value::as_str).unwrap_or_default() {
                "acct_stored" => report.accts_uploaded += 1,
                "rejected" if reply.get("code").and_then(Value::as_str) == Some("stale") => {
                    // Remote relay already has a newer revision.
                }
                _ => {
                    let code = reply
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("invalid");
                    return Err(IdentityError::new(
                        static_protocol_code(code),
                        format!("remote relay rejected acct: {code}"),
                    ));
                }
            }
        }

        // 4. Discovery (`disc`)
        for disc in &bundle.discs {
            socket.send_raw(serde_json::to_string(disc)?).await?;
            let reply = socket
                .receive_types(&["disc_stored", "rejected", "error"])
                .await?;
            match reply.get("t").and_then(Value::as_str).unwrap_or_default() {
                "disc_stored" => report.discs_uploaded += 1,
                "rejected" if reply.get("code").and_then(Value::as_str) == Some("stale") => {
                    // Remote relay already has a newer discovery sequence.
                }
                _ => {
                    let code = reply
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("invalid");
                    return Err(IdentityError::new(
                        static_protocol_code(code),
                        format!("remote relay rejected disc: {code}"),
                    ));
                }
            }
        }

        // 5. Encrypted blobs (`blob_put` -> HTTP PUT -> `blob_commit`) before records/meta
        for (blob_id, ciphertext) in &bundle.blobs {
            if !is_blob_id(blob_id) || ciphertext.is_empty() {
                return Err(IdentityError::invalid("invalid migration blob entry"));
            }
            let put_id = format!("mig_bp_{}", socket.next_id());
            socket
                .send_json(&json!({
                    "v": PROTOCOL_VERSION,
                    "t": "blob_put",
                    "id": put_id,
                    "blob": blob_id,
                    "bytes": ciphertext.len(),
                }))
                .await?;
            let answer = loop {
                let msg = socket
                    .receive_types(&["blob_exists", "blob_put_ticket", "rejected", "error"])
                    .await?;
                if msg.get("id").and_then(Value::as_str) == Some(put_id.as_str())
                    || msg.get("id").is_none()
                {
                    break msg;
                }
            };
            match answer.get("t").and_then(Value::as_str).unwrap_or_default() {
                "blob_exists" => {
                    report.blobs_existed += 1;
                    continue;
                }
                "blob_put_ticket" => {
                    let ticket = answer
                        .get("ticket")
                        .and_then(Value::as_str)
                        .ok_or_else(|| IdentityError::invalid("blob_put_ticket missing ticket"))?;
                    if let Some(better_url) = answer.get("betterUploadUrl").and_then(Value::as_str)
                    {
                        let route = answer
                            .get("uploadRoute")
                            .and_then(Value::as_str)
                            .unwrap_or(crate::s3_storage::BETTER_UPLOAD_ROUTE);
                        crate::s3_storage::execute_better_upload_ticket(
                            better_url,
                            route,
                            ticket,
                            blob_id,
                            ciphertext,
                            None,
                            socket.parsed.is_loopback(),
                            timeout,
                        )
                        .await
                        .map_err(|e| {
                            IdentityError::new(
                                "local_unavailable",
                                format!("Better Upload blob PUT failed: {e}"),
                            )
                        })?;
                    } else {
                        let upload_url = answer
                            .get("url")
                            .and_then(Value::as_str)
                            .ok_or_else(|| IdentityError::invalid("blob_put_ticket missing url"))?;
                        upload_blob_http_put(
                            upload_url,
                            &socket.parsed,
                            blob_id,
                            ticket,
                            ciphertext,
                            timeout,
                        )
                        .await?;
                    }

                    let commit_id = format!("mig_bc_{}", socket.next_id());
                    socket
                        .send_json(&json!({
                            "v": PROTOCOL_VERSION,
                            "t": "blob_commit",
                            "id": commit_id,
                            "blob": blob_id,
                        }))
                        .await?;
                    let commit_reply = loop {
                        let msg = socket
                            .receive_types(&["blob_committed", "rejected", "error"])
                            .await?;
                        if msg.get("id").and_then(Value::as_str) == Some(commit_id.as_str())
                            || msg.get("id").is_none()
                        {
                            break msg;
                        }
                    };
                    if commit_reply.get("t").and_then(Value::as_str) != Some("blob_committed") {
                        let code = commit_reply
                            .get("code")
                            .and_then(Value::as_str)
                            .unwrap_or("blob_missing");
                        return Err(IdentityError::new(
                            static_protocol_code(code),
                            format!("remote relay rejected blob_commit for {blob_id}: {code}"),
                        ));
                    }
                    report.blobs_uploaded += 1;
                }
                _ => {
                    let code = answer
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("invalid");
                    return Err(IdentityError::new(
                        static_protocol_code(code),
                        format!("remote relay rejected blob_put for {blob_id}: {code}"),
                    ));
                }
            }
        }

        // 6. Thread records (`rec`)
        for rec in &bundle.records {
            let rec_epoch = rec.get("epoch").and_then(Value::as_u64).unwrap_or(0);
            let rec_seq = rec.get("seq").and_then(Value::as_u64).unwrap_or(0);
            socket.send_raw(serde_json::to_string(rec)?).await?;
            let reply = socket
                .receive_types(&["appended", "rejected", "error"])
                .await?;
            match reply.get("t").and_then(Value::as_str).unwrap_or_default() {
                "appended" => report.records_uploaded += 1,
                "rejected" => {
                    let code = reply
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("invalid");
                    let already_present = matches!(code, "seq_conflict" | "epoch_closed")
                        && reply.get("head").and_then(Value::as_object).is_some_and(|h| {
                            let h_epoch = h.get("epoch").and_then(Value::as_u64).unwrap_or(0);
                            let h_seq = h.get("seq").and_then(Value::as_u64).unwrap_or(0);
                            h_epoch > rec_epoch || (h_epoch == rec_epoch && h_seq >= rec_seq)
                        });
                    if !already_present {
                        return Err(IdentityError::new(
                            static_protocol_code(code),
                            format!("remote relay rejected record: {code}"),
                        ));
                    }
                }
                _ => {
                    let code = reply
                        .get("code")
                        .and_then(Value::as_str)
                        .unwrap_or("invalid");
                    return Err(IdentityError::new(
                        static_protocol_code(code),
                        format!("remote relay failed record upload: {code}"),
                    ));
                }
            }
        }

        // 7. Thread metadata (`meta`)
        for meta in &bundle.metas {
            let thread = meta
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default();
            socket.send_raw(serde_json::to_string(meta)?).await?;
            socket.wait_meta_ack_or_pong(thread).await?;
            report.metas_uploaded += 1;
        }

        // 8. Thread deletion markers (`thread_deleted`)
        for marker in &bundle.deletions {
            socket.send_raw(serde_json::to_string(marker)?).await?;
            let reply = socket
                .receive_types(&["thread_delete_state", "error"])
                .await?;
            if reply.get("t").and_then(Value::as_str) == Some("thread_delete_state") {
                report.deletions_uploaded += 1;
            } else {
                let code = reply
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("invalid");
                return Err(IdentityError::new(
                    static_protocol_code(code),
                    format!("remote relay rejected thread_deleted: {code}"),
                ));
            }
        }

        Ok(report)
    }
}

// ---------------------------------------------------------------------------
// Local Account Upgrade Persistence & Handler (`perform_local_account_upgrade`)
// ---------------------------------------------------------------------------

/// Details emitted via `UpgradeContext::on_upgraded` once a `commit` succeeds and is persisted.
#[derive(Debug, Clone)]
pub struct UpgradedAccountInfo {
    pub account: String,
    pub relay: String,
    pub device: String,
    pub checkpoint: ListCheckpoint,
    pub migration: MigrationReport,
}

/// Shared daemon context used by `perform_local_account_upgrade` and `make_upgrade_account_handler`.
pub struct UpgradeContext {
    pub paths: BosunPaths,
    pub identity: DeviceIdentity,
    pub broker: Option<Arc<LocalRelayBroker>>,
    /// Optional pinned remote relay endpoint (e.g. staging or configured relay restriction).
    pub expected_relay: Option<String>,
    /// Optional split live relay URL to persist alongside `relay` in `config.json`.
    pub live_relay: Option<String>,
    /// Timeout applied to remote WebSocket/HTTP calls during `commit`.
    pub rpc_timeout: Duration,
    /// Optional explicit migration bundle (upgraded `dev`/`grant`/`acct`/`disc`/`rec`/`meta`/`thread_deleted`/`blobs`).
    pub migration_bundle: Option<LocalMigrationBundle>,
    /// When `true` (default), automatically scans `local-relay.db` (for target account) & `blobs/`.
    pub migrate_local_store: bool,
    /// Optional notification fired after a durable `commit` completes.
    pub on_upgraded: Option<Arc<dyn Fn(UpgradedAccountInfo) + Send + Sync>>,
    /// Optional notification fired after a durable `detach` completes.
    pub on_detached: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    /// Stops the daemon after it left an account that had removed this device.
    pub on_new_device: Option<Arc<dyn Fn() + Send + Sync>>,
    serialize: Arc<AsyncMutex<()>>,
}

impl UpgradeContext {
    pub fn new(paths: BosunPaths, identity: DeviceIdentity) -> Self {
        Self {
            paths,
            identity,
            broker: None,
            expected_relay: None,
            live_relay: None,
            rpc_timeout: DEFAULT_UPGRADE_RPC_TIMEOUT,
            migration_bundle: None,
            migrate_local_store: true,
            on_upgraded: None,
            on_detached: None,
            on_new_device: None,
            serialize: Arc::new(AsyncMutex::new(())),
        }
    }
}

#[derive(Debug, Clone, Default)]
struct StoredAttachmentState {
    attached_account: Option<String>,
    pair_relay: Option<String>,
    pair_checkpoint: Option<ListCheckpoint>,
    local_origin_account: Option<String>,
}

const UPGRADE_STATE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS local_relay_devs (
  account TEXT NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
) STRICT;
"#;

fn open_local_relay_db(home: &Path) -> Result<Connection, IdentityError> {
    let db_path = home.join("local-relay.db");
    let db = Connection::open(&db_path)
        .map_err(|e| IdentityError::invalid(format!("open local-relay.db failed: {e}")))?;
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| IdentityError::invalid(format!("configure local-relay.db failed: {e}")))?;
    db.execute_batch(UPGRADE_STATE_SCHEMA)
        .map_err(|e| IdentityError::invalid(format!("init local-relay.db schema failed: {e}")))?;
    Ok(db)
}

fn read_attachment_state(home: &Path) -> Result<StoredAttachmentState, IdentityError> {
    let db_path = home.join("local-relay.db");
    if !db_path.exists() {
        return Ok(StoredAttachmentState::default());
    }
    let db = open_local_relay_db(home)?;
    let get_key = |k: &str| -> Option<String> {
        db.query_row("SELECT v FROM local_relay_state WHERE k = ?1", [k], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .ok()
        .flatten()
    };
    let pair_checkpoint = get_key("pair_checkpoint")
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| parse_checkpoint(&v).ok());
    Ok(StoredAttachmentState {
        attached_account: get_key("local_attached_account"),
        pair_relay: get_key("pair_relay"),
        pair_checkpoint,
        local_origin_account: get_key("local_origin_account"),
    })
}

/// The account this machine belongs to, and its relay.
pub(crate) fn paired_account(home: &Path) -> Result<Option<(String, String)>, IdentityError> {
    let stored = read_attachment_state(home)?;
    Ok(stored.attached_account.zip(stored.pair_relay))
}

fn persist_upgrade_commit(
    ctx: &UpgradeContext,
    account: &str,
    normalized_relay: &str,
    checkpoint: &ListCheckpoint,
    list: &DeviceList,
    local_account: &str,
) -> Result<(), IdentityError> {
    // 1. Record the attached cloud account's verified device list and attachment metadata
    // while preserving the local broker's origin account (`local_relay_state.account`) and
    // `local_mode = '1'` so `local_status`, pre-login local threads, and re-attach/detach
    // remain healthy alongside the signed-in cloud session.
    if let Some(ref broker) = ctx.broker {
        broker.store_account_device_list(account, list.entries())?;
    }

    let mut db = open_local_relay_db(&ctx.paths.home)?;
    db.execute_batch("PRAGMA synchronous = FULL;")
        .map_err(|e| IdentityError::invalid(e.to_string()))?;

    let write_res = (|| -> Result<(), IdentityError> {
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        if ctx.broker.is_none() {
            for entry in list.entries() {
                let parsed = parse_device_entry(entry)?;
                let text = canonicalize(entry)?;
                let hash = b64u(&entry_hash(entry)?);
                tx.execute(
                    "INSERT OR IGNORE INTO local_relay_devs (account, seq, hash, envelope) VALUES (?1, ?2, ?3, ?4)",
                    params![account, parsed.seq as i64, hash, text],
                )
                .map_err(|e| IdentityError::invalid(e.to_string()))?;
            }
        }
        let ckpt_json = serde_json::to_string(checkpoint)?;
        for (k, v) in [
            ("local_attached_account", account),
            ("pair_relay", normalized_relay),
            ("pair_checkpoint", ckpt_json.as_str()),
            ("local_origin_account", local_account),
        ] {
            // A machine that was never used locally has no local account yet.
            if v.is_empty() {
                continue;
            }
            tx.execute(
                "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES (?1, ?2)",
                params![k, v],
            )
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        tx.commit()
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        Ok(())
    })();

    let _ = db.execute_batch("PRAGMA synchronous = NORMAL;");
    write_res?;

    // 2. Persist new remote relay URL + accountId into `~/.bosun/config.json`.
    let mut cfg = load_or_create_config(&ctx.paths, &ctx.identity)
        .map_err(|e| IdentityError::invalid(format!("load config failed: {e}")))?;
    cfg.account_id = Some(account.to_owned());
    cfg.relay = Some(normalized_relay.to_owned());
    if let Some(ref live) = ctx.live_relay {
        cfg.live_relay = Some(live.clone());
    }
    save_config(&ctx.paths, &cfg)
        .map_err(|e| IdentityError::invalid(format!("save config failed: {e}")))?;

    Ok(())
}

fn persist_upgrade_detach(
    ctx: &UpgradeContext,
    account: &str,
    stored_origin_account: Option<&str>,
    fallback_local_account: &str,
) -> Result<(), IdentityError> {
    let mut db = open_local_relay_db(&ctx.paths.home)?;
    let restore_account = stored_origin_account
        .filter(|a| is_account_id(a))
        .unwrap_or(fallback_local_account);

    db.execute_batch("PRAGMA synchronous = FULL;")
        .map_err(|e| IdentityError::invalid(e.to_string()))?;
    let write_res = (|| -> Result<(), IdentityError> {
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        for k in ["local_attached_account", "pair_relay", "pair_checkpoint", crate::sign_out::REFUSED] {
            tx.execute("DELETE FROM local_relay_state WHERE k = ?1", [k])
                .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        if account != restore_account {
            tx.execute("DELETE FROM local_relay_devs WHERE account = ?1", [account])
                .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        if is_account_id(restore_account) {
            tx.execute(
                "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('account', ?1)",
                params![restore_account],
            )
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('local_mode', '1')",
            [],
        )
        .map_err(|e| IdentityError::invalid(e.to_string()))?;
        tx.commit()
            .map_err(|e| IdentityError::invalid(e.to_string()))?;
        Ok(())
    })();
    let _ = db.execute_batch("PRAGMA synchronous = NORMAL;");
    write_res?;

    if let Ok(Some(mut cfg)) = read_config(&ctx.paths) {
        cfg.relay = None;
        cfg.live_relay = None;
        if is_account_id(restore_account) {
            cfg.account_id = Some(restore_account.to_owned());
        } else {
            cfg.account_id = None;
        }
        let _ = save_config(&ctx.paths, &cfg);
    }

    Ok(())
}

/// Validates a `LocalAccountUpgradeRequest` against all wire-protocol constraints.
///
/// Mirrors `apps/bosund/src/local-relay.ts:upgradeAccount` and
/// `apps/bosund/src/local-account-upgrade.ts:LocalAccountAttachment.upgrade`.
pub fn validate_upgrade_request(
    req: &LocalAccountUpgradeRequest,
) -> Result<ParsedRelayUrl, IdentityError> {
    if !matches!(req.action.as_str(), "prepare" | "commit" | "detach") {
        return Err(IdentityError::invalid("invalid upgrade action"));
    }
    if !is_account_id(&req.account) {
        return Err(IdentityError::invalid("invalid account id"));
    }
    if req.daemon_instance_id.is_empty() {
        return Err(IdentityError::invalid("missing daemonInstanceId"));
    }
    if req.account == req.local_account {
        return Err(IdentityError::new(
            "wrong_account",
            "target account matches local account",
        ));
    }
    if req.action != "commit" && req.checkpoint.is_some() {
        return Err(IdentityError::invalid(
            "checkpoint is only valid on commit",
        ));
    }
    if req.action == "commit" {
        let Some(ref ckpt) = req.checkpoint else {
            return Err(IdentityError::new(
                "missing_checkpoint",
                "commit requires a trusted device list checkpoint",
            ));
        };
        if ckpt.account != req.account {
            return Err(IdentityError::new(
                "wrong_account",
                "checkpoint is for another account",
            ));
        }
    }
    parse_relay_url(&req.relay)
}

/// Executes one `local_upgrade_account` step (`prepare`, `commit`, or `detach`), returning the
/// extra JSON fields merged by `local_relay.rs` into `local_upgrade_account_result`.
///
/// Wire reply fields returned:
/// - `prepare`: `{ "device": "<dev_id>", "joinRequest": { device, role, sign, box, proof } }`
/// - `commit`: `{ "device": "<dev_id>" }`
/// - `detach`: `{ "device": "<dev_id>" }` if attached, or `{}` if not attached
pub async fn perform_local_account_upgrade(
    ctx: &UpgradeContext,
    req: LocalAccountUpgradeRequest,
) -> Result<Value, IdentityError> {
    let _guard = ctx.serialize.lock().await;
    let parsed_relay = validate_upgrade_request(&req)?;
    let normalized_relay = parsed_relay.endpoint();

    if let Some(ref expected) = ctx.expected_relay {
        let expected_norm = local_upgrade_relay(expected)?;
        if normalized_relay != expected_norm {
            return Err(IdentityError::new(
                "wrong_account",
                "account relay does not match the configured service endpoint",
            ));
        }
    }

    let stored = read_attachment_state(&ctx.paths.home)?;

    if req.action == "detach" {
        if stored.attached_account.as_deref() != Some(req.account.as_str()) {
            return Ok(json!({}));
        }
        if stored
            .pair_relay
            .as_deref()
            .is_some_and(|r| r != normalized_relay)
        {
            return Err(IdentityError::new(
                "wrong_account",
                "account relay changed",
            ));
        }
        let new_device = crate::sign_out::is_removed_by_account(&ctx.paths);
        if new_device {
            crate::sign_out::ask_for_new_device(&ctx.paths)
                .map_err(|e| IdentityError::invalid(format!("save sign-out failed: {e}")))?;
        }
        persist_upgrade_detach(
            ctx,
            &req.account,
            stored.local_origin_account.as_deref(),
            &req.local_account,
        )?;
        crate::sign_out::remove_account_credentials(&ctx.paths);
        if let Some(ref cb) = ctx.on_detached {
            cb(&req.account);
        }
        if new_device {
            // The account no longer takes this device, so the daemon starts again as a new one.
            if let Some(restart) = ctx.on_new_device.clone() {
                tokio::spawn(async move {
                    // The answer goes out first.
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    restart();
                });
            }
            return Ok(json!({ "device": ctx.identity.device, "restarts": true }));
        }
        return Ok(json!({ "device": ctx.identity.device }));
    }

    if stored
        .attached_account
        .as_deref()
        .is_some_and(|a| a != req.account)
    {
        return Err(IdentityError::new(
            "wrong_account",
            "another account is attached",
        ));
    }
    if stored
        .pair_relay
        .as_deref()
        .is_some_and(|r| r != normalized_relay)
    {
        return Err(IdentityError::new(
            "wrong_account",
            "stored account enrollment does not match the relay",
        ));
    }

    let proof = join_request(&ctx.identity, &req.account);
    if req.action == "prepare" {
        return Ok(json!({
            "device": proof.device,
            "joinRequest": proof,
        }));
    }

    // `action == "commit"`
    let checkpoint = req.checkpoint.as_ref().ok_or_else(|| {
        IdentityError::new(
            "missing_checkpoint",
            "commit requires a trusted device list checkpoint",
        )
    })?;

    // 1. Connect to remote relay, verify challenge origin, and fetch/verify DeviceList.
    let list = read_pair_device_list(
        &normalized_relay,
        &req.account,
        &ctx.identity,
        checkpoint,
        ctx.rpc_timeout,
    )
    .await?;

    // 2. Verify this machine is active and its keys were added at or before `checkpoint.seq`.
    let member = list.require_active(&ctx.identity.device, Some(DeviceRole::Machine))?;
    if member.added_seq > checkpoint.seq
        || member.sign != ctx.identity.sign_public
        || member.box_pub != ctx.identity.box_public
    {
        return Err(IdentityError::new(
            "bad_add",
            "checkpoint does not include this machine's keys",
        ));
    }

    // 3. Anti-rollback / anti-fork check against any previously stored trust anchor.
    if let Some(ref prior_ckpt) = stored.pair_checkpoint {
        list.check_trusted(prior_ckpt)?;
    }

    // 4. Verify this machine received a valid, decryptable grant for the active account key.
    require_account_grant(&normalized_relay, &list, &ctx.identity, ctx.rpc_timeout).await?;

    // 5. Migrate any client-supplied or locally staged envelopes and encrypted blobs to remote relay.
    // Skip local store collection on idempotent re-commit and drop `dev` entries already present on
    // the remote relay (machines cannot re-append client-authored `dev` entries).
    let mut bundle = ctx.migration_bundle.clone().unwrap_or_default();
    let already_attached = stored.attached_account.as_deref() == Some(req.account.as_str());
    if ctx.migrate_local_store && !already_attached {
        let local_bundle = collect_local_migration_bundle(&ctx.paths.home, &req.account, false)?;
        bundle.merge_from(local_bundle);
    }
    let remote_head_seq = list.head().map(|(seq, _)| seq).unwrap_or(0);
    bundle.devs.retain(|dev| {
        parse_device_entry(dev)
            .map(|p| p.seq > remote_head_seq)
            .unwrap_or(false)
    });
    let migration = if !bundle.is_empty() {
        migrate_local_state_to_remote(
            &normalized_relay,
            &req.account,
            &ctx.identity,
            &bundle,
            ctx.rpc_timeout,
        )
        .await?
    } else {
        MigrationReport::default()
    };

    // 6. Durably persist remote relay URL + accountId into config.json and local_relay_state.
    let head_ckpt = list.checkpoint()?;
    persist_upgrade_commit(
        ctx,
        &req.account,
        &normalized_relay,
        &head_ckpt,
        &list,
        &req.local_account,
    )?;

    if let Some(ref cb) = ctx.on_upgraded {
        cb(UpgradedAccountInfo {
            account: req.account.clone(),
            relay: normalized_relay,
            device: proof.device.clone(),
            checkpoint: head_ckpt,
            migration,
        });
    }

    Ok(json!({ "device": proof.device }))
}

/// Wraps `perform_local_account_upgrade` into a `local_relay::UpgradeAccountFn` callback ready
/// for `LocalRelayOptions::on_upgrade_account`.
pub fn make_upgrade_account_handler(ctx: Arc<UpgradeContext>) -> UpgradeAccountHandler {
    Arc::new(move |req: LocalAccountUpgradeRequest| {
        let ctx = Arc::clone(&ctx);
        Box::pin(async move { perform_local_account_upgrade(&ctx, req).await })
    })
}

// ---------------------------------------------------------------------------
// Optional `device_direct` Local <-> Remote Failover Bridge
// ---------------------------------------------------------------------------

/// Transport target for `device_direct` routing and failover.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirectRouteTarget {
    Local,
    Remote,
}

/// Validates a wire `device_direct` frame (`{ v: 0, t: "device_direct", cmd }`), enforcing
/// `MAX_DIRECT_BYTES`, exact 3-field envelope, and `tun_`/`pty_` command IDs.
pub fn validate_device_direct_frame(raw: &str) -> Result<CommandEnvelope, IdentityError> {
    if raw.len() > MAX_DIRECT_BYTES {
        return Err(IdentityError::new(
            "too_large",
            "device_direct frame exceeds MAX_DIRECT_BYTES",
        ));
    }
    let val: Value =
        serde_json::from_str(raw).map_err(|_| IdentityError::invalid("invalid JSON"))?;
    let Some(obj) = val.as_object() else {
        return Err(IdentityError::invalid("device_direct must be an object"));
    };
    if obj.len() != 3
        || obj.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION))
        || obj.get("t").and_then(Value::as_str) != Some("device_direct")
    {
        return Err(IdentityError::invalid("malformed device_direct envelope"));
    }
    let cmd = parse_command_envelope(obj.get("cmd").unwrap_or(&Value::Null))?;
    if !is_direct_id(&cmd.id) && !is_terminal_envelope_id(&cmd.id) {
        return Err(IdentityError::invalid(
            "device_direct command id must start with tun_ or pty_",
        ));
    }
    Ok(cmd)
}

/// Extracts `id` if `msg` is `{ v: 0, t: "error", code: "direct_unavailable", id: "..." }`.
pub fn extract_direct_unavailable_id(msg: &Value) -> Option<&str> {
    if msg.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION))
        || msg.get("t").and_then(Value::as_str) != Some("error")
        || msg.get("code").and_then(Value::as_str) != Some("direct_unavailable")
    {
        return None;
    }
    msg.get("id").and_then(Value::as_str)
}

#[derive(Default)]
struct BridgeState {
    local_peers: HashSet<String>,
    remote_peers: HashSet<String>,
    recent_failovers: VecDeque<String>,
    recent_failover_set: HashSet<String>,
}

impl BridgeState {
    fn mark_failover(&mut self, id: &str) -> bool {
        if !self.recent_failover_set.insert(id.to_owned()) {
            return false;
        }
        self.recent_failovers.push_back(id.to_owned());
        while self.recent_failovers.len() > DIRECT_FAILOVER_DEDUP_CAP {
            if let Some(evicted) = self.recent_failovers.pop_front() {
                self.recent_failover_set.remove(&evicted);
            }
        }
        true
    }
}

/// Coordinates `device_direct` frame routing and failover between the local Unix socket
/// (`LocalRelayBroker`) and the remote WSS relay (`RemoteRelaySession`) when signed in.
pub struct DeviceDirectBridge {
    self_device: String,
    local_tx: mpsc::UnboundedSender<String>,
    remote_tx: mpsc::UnboundedSender<String>,
    remote_status: watch::Receiver<RemoteRelayStatus>,
    state: Mutex<BridgeState>,
}

impl DeviceDirectBridge {
    pub fn new(
        self_device: impl Into<String>,
        local_tx: mpsc::UnboundedSender<String>,
        remote_tx: mpsc::UnboundedSender<String>,
        remote_status: watch::Receiver<RemoteRelayStatus>,
    ) -> Arc<Self> {
        Arc::new(Self {
            self_device: self_device.into(),
            local_tx,
            remote_tx,
            remote_status,
            state: Mutex::new(BridgeState::default()),
        })
    }

    pub fn is_remote_connected(&self) -> bool {
        matches!(*self.remote_status.borrow(), RemoteRelayStatus::Connected { .. })
    }

    pub fn is_peer_online_local(&self, device: &str) -> bool {
        self.state.lock().unwrap().local_peers.contains(device)
    }

    pub fn is_peer_online_remote(&self, device: &str) -> bool {
        self.state.lock().unwrap().remote_peers.contains(device)
    }

    /// Updates local or remote peer presence from `welcome`, `presence`, or `direct_presence`.
    pub fn observe_presence(&self, source: DirectRouteTarget, msg: &Value) {
        let mut state = self.state.lock().unwrap();
        let set = match source {
            DirectRouteTarget::Local => &mut state.local_peers,
            DirectRouteTarget::Remote => &mut state.remote_peers,
        };
        match msg.get("t").and_then(Value::as_str).unwrap_or_default() {
            "welcome" => {
                set.clear();
                if let Some(arr) = msg.get("online").and_then(Value::as_array) {
                    for dev in arr.iter().filter_map(Value::as_str) {
                        if is_device_id(dev) && dev != self.self_device {
                            set.insert(dev.to_owned());
                        }
                    }
                }
            }
            "presence" | "direct_presence" => {
                if let (Some(dev), Some(online)) = (
                    msg.get("device").and_then(Value::as_str),
                    msg.get("online").and_then(Value::as_bool),
                ) {
                    if is_device_id(dev) && dev != self.self_device {
                        if online {
                            set.insert(dev.to_owned());
                        } else {
                            set.remove(dev);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    pub fn clear_remote_peers(&self) {
        self.state.lock().unwrap().remote_peers.clear();
    }

    /// Routes an outbound `device_direct` frame, preferring local Unix socket when the target
    /// peer is locally online and failing over to the remote WSS relay otherwise.
    pub fn route_outbound_direct(&self, raw: &str) -> Result<DirectRouteTarget, IdentityError> {
        let cmd = validate_device_direct_frame(raw)?;
        let local_online = self.is_peer_online_local(&cmd.to);
        if local_online && self.local_tx.send(raw.to_owned()).is_ok() {
            return Ok(DirectRouteTarget::Local);
        }
        if self.is_remote_connected() && self.remote_tx.send(raw.to_owned()).is_ok() {
            return Ok(DirectRouteTarget::Remote);
        }
        Err(IdentityError::new(
            "direct_unavailable",
            "target peer is unavailable on both local and remote relays",
        ))
    }

    /// Retries a `device_direct` frame on the alternate transport after receiving
    /// `direct_unavailable`, bounded to at most one failover per command ID.
    pub fn failover_after_unavailable(
        &self,
        original_raw: &str,
        failed_on: DirectRouteTarget,
    ) -> Result<DirectRouteTarget, IdentityError> {
        let cmd = validate_device_direct_frame(original_raw)?;
        {
            let mut state = self.state.lock().unwrap();
            if !state.mark_failover(&cmd.id) {
                return Err(IdentityError::new(
                    "direct_unavailable",
                    "device_direct failover already attempted",
                ));
            }
        }
        match failed_on {
            DirectRouteTarget::Local => {
                if self.is_remote_connected() && self.remote_tx.send(original_raw.to_owned()).is_ok() {
                    Ok(DirectRouteTarget::Remote)
                } else {
                    Err(IdentityError::new(
                        "direct_unavailable",
                        "remote relay unavailable for device_direct failover",
                    ))
                }
            }
            DirectRouteTarget::Remote => {
                if self.is_peer_online_local(&cmd.to)
                    && self.local_tx.send(original_raw.to_owned()).is_ok()
                {
                    Ok(DirectRouteTarget::Local)
                } else {
                    Err(IdentityError::new(
                        "direct_unavailable",
                        "local peer unavailable for device_direct failover",
                    ))
                }
            }
        }
    }

    /// Forwards an inbound `device_direct` frame arriving from `received_from` to the opposite
    /// transport when addressed to a peer reachable there (never looping back to `self_device`).
    pub fn forward_inbound_direct(
        &self,
        raw: &str,
        received_from: DirectRouteTarget,
    ) -> Result<bool, IdentityError> {
        let cmd = validate_device_direct_frame(raw)?;
        if cmd.from == self.self_device || cmd.to == self.self_device {
            return Ok(false);
        }
        match received_from {
            DirectRouteTarget::Remote => {
                if self.is_peer_online_local(&cmd.to) {
                    return Ok(self.local_tx.send(raw.to_owned()).is_ok());
                }
                Ok(false)
            }
            DirectRouteTarget::Local => {
                if self.is_remote_connected() && self.is_peer_online_remote(&cmd.to) {
                    return Ok(self.remote_tx.send(raw.to_owned()).is_ok());
                }
                Ok(false)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Unified Auto-Reconnecting Remote WSS Relay Transport (`RemoteRelaySession`)
// ---------------------------------------------------------------------------

/// Parsed capabilities returned by the remote relay's `welcome` message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteWelcomeInfo {
    pub device: String,
    pub online: Vec<String>,
    pub meta_resume: bool,
    pub meta_compact: bool,
    pub thread_delete: bool,
    pub push: bool,
    pub relay_transport: bool,
    pub min_relay_transport_version: Option<u64>,
    pub relay_origin: Option<String>,
}

/// Live connection state published by `RemoteRelaySession`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteRelayStatus {
    Connecting,
    Connected {
        generation: u64,
        welcome: RemoteWelcomeInfo,
    },
    ChallengeOriginMismatch {
        expected: String,
        actual: String,
    },
    Unauthorized {
        code: u16,
        reason: String,
    },
    Disconnected {
        close_code: Option<u16>,
        reason: String,
    },
    Stopped,
}

/// Configuration for `RemoteRelaySession`.
#[derive(Clone)]
pub struct RemoteRelayOptions {
    pub relay_url: String,
    pub live_relay_url: Option<String>,
    pub account_id: String,
    pub identity: DeviceIdentity,
    pub initial_backoff: Duration,
    pub max_backoff: Duration,
    pub heartbeat_interval: Duration,
    pub handshake_timeout: Duration,
    pub direct_bridge: Option<Arc<DeviceDirectBridge>>,
    /// The token of a development relay that knows no device signatures.
    pub shared_token: Option<String>,
    pub(crate) pace: Arc<Pace>,
}

impl RemoteRelayOptions {
    pub fn new(
        relay_url: impl Into<String>,
        account_id: impl Into<String>,
        identity: DeviceIdentity,
    ) -> Self {
        Self {
            relay_url: relay_url.into(),
            live_relay_url: None,
            account_id: account_id.into(),
            identity,
            initial_backoff: INITIAL_BACKOFF,
            max_backoff: MAX_BACKOFF,
            heartbeat_interval: HEARTBEAT_INTERVAL,
            handshake_timeout: DEFAULT_UPGRADE_RPC_TIMEOUT,
            direct_bridge: None,
            shared_token: None,
            pace: Default::default(),
        }
    }
}

/// Control handle for a running `RemoteRelaySession` after splitting out its `(tx, rx)` channels.
pub struct RemoteRelayHandle {
    endpoint: String,
    origin: String,
    status_rx: watch::Receiver<RemoteRelayStatus>,
    session_reset_rx: watch::Receiver<u64>,
    reset_tx: watch::Sender<u64>,
    shutdown_tx: watch::Sender<bool>,
    farewell: Arc<Mutex<Option<String>>>,
    task: JoinHandle<()>,
}

impl RemoteRelayHandle {
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn status_rx(&self) -> watch::Receiver<RemoteRelayStatus> {
        self.status_rx.clone()
    }

    /// Monotonic session generation (`0` before first `welcome`, `1`, `2`, ... on each connect/reconnect).
    ///
    /// Watching `session_reset_rx.changed()` lets `EngineSession` detect reconnects cleanly and
    /// re-run `devs`/`grants`/`discs` catch-up + republish discovery.
    pub fn session_reset_rx(&self) -> watch::Receiver<u64> {
        self.session_reset_rx.clone()
    }

    pub fn is_connected(&self) -> bool {
        matches!(*self.status_rx.borrow(), RemoteRelayStatus::Connected { .. })
    }

    /// Forces the active socket to close and reconnect immediately.
    pub fn request_reset(&self) {
        let next = self.reset_tx.borrow().wrapping_add(1);
        let _ = self.reset_tx.send(next);
    }

    /// Requests graceful shutdown and awaits background task completion.
    pub async fn shutdown(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = self.task.await;
    }

    /// The same, with one last message if the relay is connected.
    pub async fn shutdown_with(self, farewell: String) {
        *self.farewell.lock().unwrap() = Some(farewell);
        self.shutdown().await;
    }
}

/// Persistent auto-reconnecting remote WSS relay transport speaking the exact same
/// `(UnboundedSender<String>, UnboundedReceiver<String>)` line-JSON interface as
/// `InProcessRelayClient`.
pub struct RemoteRelaySession {
    pub tx: mpsc::UnboundedSender<String>,
    pub rx: mpsc::UnboundedReceiver<String>,
    handle: RemoteRelayHandle,
}

impl RemoteRelaySession {
    /// Validates `opts.relay_url` and spawns the persistent auto-reconnecting WSS transport task.
    pub fn start(
        opts: RemoteRelayOptions,
        external_shutdown_rx: watch::Receiver<bool>,
    ) -> Result<Self, IdentityError> {
        let parsed = parse_relay_url(&opts.relay_url)?;
        if !is_account_id(&opts.account_id) {
            return Err(IdentityError::invalid("invalid account id"));
        }

        let (outbound_tx, outbound_rx) = mpsc::unbounded_channel::<String>();
        let (inbound_tx, inbound_rx) = mpsc::unbounded_channel::<String>();
        let (status_tx, status_rx) = watch::channel(RemoteRelayStatus::Connecting);
        let (session_reset_tx, session_reset_rx) = watch::channel(0u64);
        let (reset_tx, reset_rx) = watch::channel(0u64);
        let (local_shutdown_tx, local_shutdown_rx) = watch::channel(false);

        let farewell = Arc::new(Mutex::new(None));
        let last_message = Arc::clone(&farewell);

        let loop_parsed = parsed.clone();
        let task = tokio::spawn(async move {
            run_remote_session_loop(
                opts,
                loop_parsed,
                inbound_tx,
                outbound_rx,
                status_tx,
                session_reset_tx,
                reset_rx,
                local_shutdown_rx,
                external_shutdown_rx,
                last_message,
            )
            .await;
        });

        let handle = RemoteRelayHandle {
            endpoint: parsed.endpoint(),
            origin: parsed.origin(),
            status_rx,
            session_reset_rx,
            reset_tx,
            shutdown_tx: local_shutdown_tx,
            farewell,
            task,
        };

        Ok(Self {
            tx: outbound_tx,
            rx: inbound_rx,
            handle,
        })
    }

    pub fn sender(&self) -> mpsc::UnboundedSender<String> {
        self.tx.clone()
    }

    pub fn send_text(&self, text: String) -> Result<(), mpsc::error::SendError<String>> {
        self.tx.send(text)
    }

    pub fn send_json(&self, value: &Value) -> Result<(), IdentityError> {
        let text = serde_json::to_string(value)?;
        self.tx
            .send(text)
            .map_err(|_| IdentityError::new("local_unavailable", "remote relay session closed"))
    }

    pub async fn recv_text(&mut self) -> Option<String> {
        self.rx.recv().await
    }

    pub async fn recv_json(&mut self) -> Option<Result<Value, serde_json::Error>> {
        self.rx.recv().await.map(|line| serde_json::from_str(&line))
    }

    pub fn status_rx(&self) -> watch::Receiver<RemoteRelayStatus> {
        self.handle.status_rx()
    }

    pub fn session_reset_rx(&self) -> watch::Receiver<u64> {
        self.handle.session_reset_rx()
    }

    pub fn is_connected(&self) -> bool {
        self.handle.is_connected()
    }

    pub fn origin(&self) -> &str {
        self.handle.origin()
    }

    pub fn endpoint(&self) -> &str {
        self.handle.endpoint()
    }

    pub fn request_reset(&self) {
        self.handle.request_reset();
    }

    /// Splits into raw `(tx, rx, handle)` matching `InProcessRelayClient::into_split`.
    pub fn into_parts(
        self,
    ) -> (
        mpsc::UnboundedSender<String>,
        mpsc::UnboundedReceiver<String>,
        RemoteRelayHandle,
    ) {
        (self.tx, self.rx, self.handle)
    }

    /// Converts directly into an `InProcessRelayClient` + `RemoteRelayHandle` so `EngineSession`
    /// can drive remote WSS relays identically to `LocalRelayBroker`.
    pub fn into_in_process_client(self) -> (InProcessRelayClient, RemoteRelayHandle) {
        (
            InProcessRelayClient {
                tx: self.tx,
                rx: self.rx,
            },
            self.handle,
        )
    }

    pub async fn shutdown(self) {
        drop(self.tx);
        drop(self.rx);
        self.handle.shutdown().await;
    }
}

enum SessionDisconnect {
    Shutdown,
    Reset,
    OriginMismatch { expected: String, actual: String },
    Closed { code: Option<u16>, reason: String },
    TransportError(String),
}

fn parse_welcome_info(val: &Value, expected_device: &str) -> Option<RemoteWelcomeInfo> {
    if val.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION))
        || val.get("t").and_then(Value::as_str) != Some("welcome")
    {
        return None;
    }
    let device = val.get("device").and_then(Value::as_str)?;
    if device != expected_device {
        return None;
    }
    let online = val
        .get("online")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    Some(RemoteWelcomeInfo {
        device: device.to_owned(),
        online,
        meta_resume: val.get("metaResume") == Some(&Value::Bool(true)),
        meta_compact: val.get("metaCompact") == Some(&Value::Bool(true)),
        thread_delete: val.get("threadDelete") == Some(&Value::Bool(true)),
        push: val.get("push") == Some(&Value::Bool(true)),
        relay_transport: val.get("relayTransport") == Some(&Value::Bool(true)),
        min_relay_transport_version: val
            .get("minRelayTransportVersion")
            .and_then(Value::as_u64),
        relay_origin: val
            .get("relayOrigin")
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

fn is_shutdown(
    local_rx: &watch::Receiver<bool>,
    external_rx: &watch::Receiver<bool>,
) -> bool {
    *local_rx.borrow() || *external_rx.borrow()
}

/// Where live messages go when the account service does not pass them on.
fn live_relay_origin(opts: &RemoteRelayOptions, account: &ParsedRelayUrl, welcome: &RemoteWelcomeInfo) -> Option<String> {
    let named = welcome.relay_origin.as_deref();
    let configured = opts.live_relay_url.as_deref().filter(|url| !url.trim().is_empty());
    let offer = direct_relay_offer(
        welcome.relay_transport,
        welcome.min_relay_transport_version,
        named,
        &account.origin(),
        configured.or(named),
        account.scheme == "ws",
    );
    if welcome.relay_transport && offer.is_none() {
        warn!(named, configured, "no way to the live relay, so terminals and development servers stay on this machine");
    }
    offer.map(|offer| offer.audience)
}

fn is_device_direct(text: &str) -> bool {
    text.len() <= MAX_DIRECT_BYTES && serde_json::from_str::<Value>(text).is_ok_and(|message| message["t"] == "device_direct")
}

/// Keeps track of who is there, and passes a live message for another device of this computer on.
fn observe_direct(bridge: Option<&DeviceDirectBridge>, text: &str) -> Value {
    let message: Value = serde_json::from_str(text).unwrap_or_default();
    if let Some(bridge) = bridge {
        match message["t"].as_str() {
            Some("presence" | "direct_presence") => bridge.observe_presence(DirectRouteTarget::Remote, &message),
            Some("device_direct") => drop(bridge.forward_inbound_direct(text, DirectRouteTarget::Remote)),
            _ => {}
        }
    }
    message
}

const FAREWELL_TIMEOUT: Duration = Duration::from_secs(2);

#[allow(clippy::too_many_arguments)]
async fn run_remote_session_loop(
    opts: RemoteRelayOptions,
    parsed: ParsedRelayUrl,
    inbound_tx: mpsc::UnboundedSender<String>,
    mut outbound_rx: mpsc::UnboundedReceiver<String>,
    status_tx: watch::Sender<RemoteRelayStatus>,
    session_reset_tx: watch::Sender<u64>,
    mut reset_rx: watch::Receiver<u64>,
    mut local_shutdown_rx: watch::Receiver<bool>,
    mut external_shutdown_rx: watch::Receiver<bool>,
    farewell: Arc<Mutex<Option<String>>>,
) {
    let endpoint = parsed.endpoint();
    let expected_origin_str = parsed.origin();
    let mut backoff = BackoffSchedule::new(opts.initial_backoff, opts.max_backoff);
    let mut backlog = Backlog::new();
    let mut session_gen: u64 = 0;

    loop {
        if is_shutdown(&local_shutdown_rx, &external_shutdown_rx) {
            break;
        }
        let _ = status_tx.send(RemoteRelayStatus::Connecting);
        debug!(origin = %expected_origin_str, device = %opts.identity.device, "connecting to remote Bosun relay");

        let connect_fut = tokio::time::timeout(
            opts.handshake_timeout,
            tokio_tungstenite::connect_async(&endpoint),
        );
        let connect_res = tokio::select! {
            biased;
            _ = local_shutdown_rx.changed() => {
                if *local_shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            _ = external_shutdown_rx.changed() => {
                if *external_shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            res = connect_fut => res,
        };

        let mut had_session = false;
        let disconnect = match connect_res {
            Ok(Ok((ws_stream, _))) => {
                let (mut ws_tx, mut ws_rx) = ws_stream.split();
                // 1. Perform `hello` -> `challenge` (origin check!) -> `auth` -> `welcome`.
                let mut hello = json!({
                    "v": PROTOCOL_VERSION,
                    "t": "hello",
                    "account": opts.account_id,
                    "device": opts.identity.device,
                    "mode": "device",
                });
                if let Some(token) = &opts.shared_token {
                    hello = json!({ "v": PROTOCOL_VERSION, "t": "hello", "device": opts.identity.device, "token": token });
                } else {
                    hello
                        .as_object_mut()
                        .unwrap()
                        .insert("relayTransportVersion".to_owned(), json!(1));
                }

                let handshake_res = perform_session_handshake(
                    &mut ws_tx,
                    &mut ws_rx,
                    &hello.to_string(),
                    opts.shared_token.is_none().then_some(expected_origin_str.as_str()),
                    &opts.account_id,
                    &opts.identity,
                    opts.handshake_timeout,
                )
                .await;

                match handshake_res {
                    Ok((welcome_raw, welcome_info)) => {
                        had_session = true;
                        backoff = BackoffSchedule::new(opts.initial_backoff, opts.max_backoff);
                        session_gen += 1;
                        info!(
                            origin = %expected_origin_str,
                            generation = session_gen,
                            "remote relay authenticated"
                        );
                        if let Some(ref bridge) = opts.direct_bridge {
                            if let Ok(val) = serde_json::from_str::<Value>(&welcome_raw) {
                                bridge.observe_presence(DirectRouteTarget::Remote, &val);
                            }
                        }
                        let _ = status_tx.send(RemoteRelayStatus::Connected {
                            generation: session_gen,
                            welcome: welcome_info.clone(),
                        });
                        let _ = session_reset_tx.send(session_gen);
                        let _ = inbound_tx.send(welcome_raw);

                        // 2. Steady-state bidirectional line-JSON relay loop.
                        let mut heartbeat = tokio::time::interval(opts.heartbeat_interval);
                        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                        heartbeat.tick().await;

                        let live_origin = live_relay_origin(&opts, &parsed, &welcome_info);
                        let (live_tx, mut live_rx) = mpsc::unbounded_channel::<LiveRelayEvent>();
                        let mut live: Option<LiveRelay> = None;

                        loop {
                            tokio::select! {
                                biased;
                                _ = local_shutdown_rx.changed() => {
                                    if *local_shutdown_rx.borrow() {
                                        let farewell = farewell.lock().unwrap().take();
                                        if let Some(text) = farewell {
                                            let _ = tokio::time::timeout(FAREWELL_TIMEOUT, ws_tx.send(Message::Text(text))).await;
                                        }
                                        let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                            code: CloseCode::Normal,
                                            reason: Cow::Borrowed("bye"),
                                        }))).await;
                                        break SessionDisconnect::Shutdown;
                                    }
                                }
                                _ = external_shutdown_rx.changed() => {
                                    if *external_shutdown_rx.borrow() {
                                        let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                            code: CloseCode::Normal,
                                            reason: Cow::Borrowed("bye"),
                                        }))).await;
                                        break SessionDisconnect::Shutdown;
                                    }
                                }
                                changed = reset_rx.changed() => {
                                    if changed.is_ok() {
                                        let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                            code: CloseCode::from(4000u16),
                                            reason: Cow::Borrowed("reset"),
                                        }))).await;
                                        break SessionDisconnect::Reset;
                                    }
                                }
                                _ = heartbeat.tick() => {
                                    if let Err(err) = ws_tx.send(Message::Ping(Vec::new())).await {
                                        break SessionDisconnect::TransportError(err.to_string());
                                    }
                                }
                                Some(event) = live_rx.recv() => match event {
                                    LiveRelayEvent::TokenWanted => {
                                        let request = json!({ "v": PROTOCOL_VERSION, "t": "relay_token_request" });
                                        if let Err(err) = ws_tx.send(Message::Text(request.to_string())).await {
                                            break SessionDisconnect::TransportError(err.to_string());
                                        }
                                    }
                                    LiveRelayEvent::Message(text) => {
                                        observe_direct(opts.direct_bridge.as_deref(), &text);
                                        if inbound_tx.send(text).is_err() {
                                            let _ = ws_tx.send(Message::Close(None)).await;
                                            break SessionDisconnect::Shutdown;
                                        }
                                    }
                                },
                                maybe_out = async {
                                    opts.pace.ready().await;
                                    outbound_rx.recv().await
                                } => {
                                    let Some(out_text) = maybe_out else {
                                        let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                            code: CloseCode::Normal,
                                            reason: Cow::Borrowed("bye"),
                                        }))).await;
                                        break SessionDisconnect::Shutdown;
                                    };
                                    if out_text.len() > MAX_ENVELOPE_BYTES {
                                        warn!("dropping outbound remote relay frame exceeding MAX_ENVELOPE_BYTES");
                                        continue;
                                    }
                                    // The account service of a split deployment passes on no live messages.
                                    if live_origin.is_some() && is_device_direct(&out_text) {
                                        if let Some(live) = &live {
                                            live.send(out_text);
                                        }
                                        continue;
                                    }
                                    let Some(out_text) = backlog.hold(out_text) else { continue };
                                    opts.pace.sent();
                                    if let Err(err) = ws_tx.send(Message::Text(out_text)).await {
                                        break SessionDisconnect::TransportError(err.to_string());
                                    }
                                }
                                _ = backlog.ready(&opts.pace), if !backlog.is_empty() => {
                                    let Some(out_text) = backlog.next() else { continue };
                                    opts.pace.sent();
                                    if let Err(err) = ws_tx.send(Message::Text(out_text)).await {
                                        break SessionDisconnect::TransportError(err.to_string());
                                    }
                                }
                                maybe_in = ws_rx.next() => {
                                    match maybe_in {
                                        Some(Ok(Message::Text(text))) => {
                                            if text.len() > MAX_ENVELOPE_BYTES {
                                                warn!("ignoring oversize inbound remote relay frame");
                                                continue;
                                            }
                                            let val = observe_direct(opts.direct_bridge.as_deref(), &text);
                                            match (val["t"].as_str(), &live_origin) {
                                                // A pass is only given out once every waiting command is delivered.
                                                (Some("mailbox_end"), Some(origin)) if live.is_none() => {
                                                    live = Some(LiveRelay::start(
                                                        origin.clone(), opts.account_id.clone(), opts.identity.clone(), live_tx.clone(),
                                                    ));
                                                }
                                                (Some("relay_token"), _) => {
                                                    if let Some(live) = &live {
                                                        live.receive_token(&val);
                                                    }
                                                    continue;
                                                }
                                                _ => {}
                                            }
                                            if inbound_tx.send(text).is_err() {
                                                let _ = ws_tx.send(Message::Close(None)).await;
                                                break SessionDisconnect::Shutdown;
                                            }
                                        }
                                        Some(Ok(Message::Ping(payload))) => {
                                            if let Err(err) = ws_tx.send(Message::Pong(payload)).await {
                                                break SessionDisconnect::TransportError(err.to_string());
                                            }
                                        }
                                        Some(Ok(Message::Pong(_))) => {}
                                        Some(Ok(Message::Close(frame))) => {
                                            let code = frame.as_ref().map(|f| u16::from(f.code));
                                            let reason = frame
                                                .as_ref()
                                                .map(|f| f.reason.to_string())
                                                .unwrap_or_default();
                                            break SessionDisconnect::Closed { code, reason };
                                        }
                                        Some(Err(err)) => {
                                            break SessionDisconnect::TransportError(err.to_string());
                                        }
                                        None => {
                                            break SessionDisconnect::Closed {
                                                code: None,
                                                reason: "eof".to_owned(),
                                            };
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }
                    Err(disconnect) => disconnect,
                }
            }
            Ok(Err(err)) => SessionDisconnect::TransportError(err.to_string()),
            Err(_) => SessionDisconnect::TransportError("connect timeout".to_owned()),
        };

        if let Some(ref bridge) = opts.direct_bridge {
            bridge.clear_remote_peers();
        }
        // Drain stale outbound frames queued for the dead session so reconnect starts cleanly.
        if had_session {
            while outbound_rx.try_recv().is_ok() {}
            backlog.clear();
        }

        let delay = match disconnect {
            SessionDisconnect::Shutdown => break,
            SessionDisconnect::Reset => {
                let _ = status_tx.send(RemoteRelayStatus::Disconnected {
                    close_code: Some(4000),
                    reason: "reset".to_owned(),
                });
                Duration::from_millis(50)
            }
            SessionDisconnect::OriginMismatch { expected, actual } => {
                warn!(
                    expected = %expected,
                    actual = %actual,
                    "refusing to sign remote relay challenge with mismatched origin"
                );
                let _ = status_tx.send(RemoteRelayStatus::ChallengeOriginMismatch {
                    expected,
                    actual,
                });
                backoff.next_delay()
            }
            SessionDisconnect::Closed {
                code: Some(1012),
                reason,
            } => {
                let _ = status_tx.send(RemoteRelayStatus::Disconnected {
                    close_code: Some(1012),
                    reason,
                });
                RESTART_RECONNECT_DELAY.min(opts.max_backoff)
            }
            SessionDisconnect::Closed {
                code: Some(code @ (4401 | 4403)),
                reason,
            } => {
                warn!(code, "remote relay refused authentication");
                let _ = status_tx.send(RemoteRelayStatus::Unauthorized { code, reason });
                opts.max_backoff
            }
            SessionDisconnect::Closed { code, reason } => {
                if code == Some(1013) {
                    warn!("the relay closed the connection because of too many messages");
                    opts.pace.slow_down();
                }
                let _ = status_tx.send(RemoteRelayStatus::Disconnected {
                    close_code: code,
                    reason,
                });
                backoff.next_delay()
            }
            SessionDisconnect::TransportError(reason) => {
                let _ = status_tx.send(RemoteRelayStatus::Disconnected {
                    close_code: None,
                    reason,
                });
                backoff.next_delay()
            }
        };

        tokio::select! {
            biased;
            _ = local_shutdown_rx.changed() => {
                if *local_shutdown_rx.borrow() {
                    break;
                }
            }
            _ = external_shutdown_rx.changed() => {
                if *external_shutdown_rx.borrow() {
                    break;
                }
            }
            changed = reset_rx.changed() => {
                if changed.is_ok() {
                    backoff = BackoffSchedule::new(opts.initial_backoff, opts.max_backoff);
                }
            }
            _ = tokio::time::sleep(delay) => {}
        }
    }

    let _ = status_tx.send(RemoteRelayStatus::Stopped);
}

async fn perform_session_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocketStream<S>, Message>,
    ws_rx: &mut futures_util::stream::SplitStream<WebSocketStream<S>>,
    hello_text: &str,
    challenged_by: Option<&str>,
    account_id: &str,
    identity: &DeviceIdentity,
    timeout: Duration,
) -> Result<(String, RemoteWelcomeInfo), SessionDisconnect> {
    tokio::time::timeout(timeout, ws_tx.send(Message::Text(hello_text.to_owned())))
        .await
        .map_err(|_| SessionDisconnect::TransportError("hello send timeout".to_owned()))?
        .map_err(|e| SessionDisconnect::TransportError(e.to_string()))?;

    if let Some(expected_origin_str) = challenged_by {
        // Wait for `challenge`.
        let challenge_val = recv_handshake_json(ws_tx, ws_rx, timeout).await?;
        if challenge_val.get("t").and_then(Value::as_str) == Some("challenge") {
            if let Some(actual_relay) = challenge_val.get("relay").and_then(Value::as_str) {
                if actual_relay != expected_origin_str {
                    let _ = ws_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::from(4000u16),
                            reason: Cow::Borrowed("invalid relay challenge"),
                        })))
                        .await;
                    return Err(SessionDisconnect::OriginMismatch {
                        expected: expected_origin_str.to_owned(),
                        actual: actual_relay.to_owned(),
                    });
                }
            }
        }
        let challenge = match validate_relay_challenge(&challenge_val, expected_origin_str) {
            Ok(ch) => ch,
            Err(err) => {
                let _ = ws_tx
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::from(4000u16),
                        reason: Cow::Borrowed("invalid relay challenge"),
                    })))
                    .await;
                return Err(SessionDisconnect::Closed {
                    code: Some(4000),
                    reason: err.to_string(),
                });
            }
        };

        let auth = relay_auth_response(account_id, identity, &challenge)
            .map_err(|e| SessionDisconnect::TransportError(e.to_string()))?;
        let auth_text = serde_json::to_string(&auth)
            .map_err(|e| SessionDisconnect::TransportError(e.to_string()))?;
        tokio::time::timeout(timeout, ws_tx.send(Message::Text(auth_text)))
            .await
            .map_err(|_| SessionDisconnect::TransportError("auth send timeout".to_owned()))?
            .map_err(|e| SessionDisconnect::TransportError(e.to_string()))?;
    }

    // Wait for `welcome`.
    let (welcome_raw, welcome_val) = recv_handshake_raw_and_json(ws_tx, ws_rx, timeout).await?;
    if welcome_val.get("t").and_then(Value::as_str) == Some("error") {
        let code_str = welcome_val
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("unauthorized");
        let close_code = match code_str {
            "revoked" | "disabled" => Some(4403),
            "unauthorized" => Some(4401),
            _ => Some(4000),
        };
        let _ = ws_tx.send(Message::Close(None)).await;
        return Err(SessionDisconnect::Closed {
            code: close_code,
            reason: code_str.to_owned(),
        });
    }
    let Some(welcome_info) = parse_welcome_info(&welcome_val, &identity.device) else {
        let _ = ws_tx
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::from(4000u16),
                reason: Cow::Borrowed("unexpected welcome"),
            })))
            .await;
        return Err(SessionDisconnect::Closed {
            code: Some(4000),
            reason: "unexpected welcome".to_owned(),
        });
    };

    Ok((welcome_raw, welcome_info))
}

async fn recv_handshake_json<S: AsyncRead + AsyncWrite + Unpin>(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocketStream<S>, Message>,
    ws_rx: &mut futures_util::stream::SplitStream<WebSocketStream<S>>,
    timeout: Duration,
) -> Result<Value, SessionDisconnect> {
    let (_, val) = recv_handshake_raw_and_json(ws_tx, ws_rx, timeout).await?;
    Ok(val)
}

async fn recv_handshake_raw_and_json<S: AsyncRead + AsyncWrite + Unpin>(
    ws_tx: &mut futures_util::stream::SplitSink<WebSocketStream<S>, Message>,
    ws_rx: &mut futures_util::stream::SplitStream<WebSocketStream<S>>,
    timeout: Duration,
) -> Result<(String, Value), SessionDisconnect> {
    loop {
        let next = tokio::time::timeout(timeout, ws_rx.next())
            .await
            .map_err(|_| SessionDisconnect::TransportError("handshake read timeout".to_owned()))?;
        match next {
            Some(Ok(Message::Text(text))) => {
                if text.len() > MAX_ENVELOPE_BYTES {
                    return Err(SessionDisconnect::Closed {
                        code: Some(1009),
                        reason: "message too large".to_owned(),
                    });
                }
                let val: Value = serde_json::from_str(&text)
                    .map_err(|e| SessionDisconnect::TransportError(e.to_string()))?;
                return Ok((text, val));
            }
            Some(Ok(Message::Ping(p))) => {
                let _ = ws_tx.send(Message::Pong(p)).await;
            }
            Some(Ok(Message::Pong(_))) => {}
            Some(Ok(Message::Close(frame))) => {
                let code = frame.as_ref().map(|f| u16::from(f.code));
                let reason = frame
                    .as_ref()
                    .map(|f| f.reason.to_string())
                    .unwrap_or_default();
                return Err(SessionDisconnect::Closed { code, reason });
            }
            Some(Err(err)) => return Err(SessionDisconnect::TransportError(err.to_string())),
            None => {
                return Err(SessionDisconnect::Closed {
                    code: None,
                    reason: "eof".to_owned(),
                });
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Unit & Loopback WebSocket Integration Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{
        build_command, build_discovery, build_record, create_device, ed25519_verify, genesis_hash,
        relay_auth_digest,
    };
    use crate::identity_ext::{
        create_local_identity_bundle, sign_thread_deleted, verify_join_request, JoinRequest,
        ThreadDeletionHead, ThreadDescriptor,
    };
    use crate::local_relay::LocalRelayOptions;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    #[test]
    fn url_origin_validation_and_whatwg_normalization() {
        // Default ports stripped, scheme/host lowercased, root path normalized to `/ws`.
        let p1 = parse_relay_url("WSS://Bosun-Relay.Douni.One:443").unwrap();
        assert_eq!(p1.origin(), "wss://bosun-relay.douni.one");
        assert_eq!(p1.endpoint(), "wss://bosun-relay.douni.one/ws");
        assert_eq!(p1.http_origin(), "https://bosun-relay.douni.one");
        assert!(!p1.is_loopback());

        assert_eq!(
            local_upgrade_relay("wss://bosun-relay.douni.one/").unwrap(),
            "wss://bosun-relay.douni.one/ws"
        );
        assert_eq!(
            expected_origin("wss://bosun-relay.douni.one:443/ws").unwrap(),
            "wss://bosun-relay.douni.one"
        );
        // Non-default ports preserved (including wss:80 and ws:443).
        assert_eq!(
            expected_origin("wss://bosun-relay.douni.one:8443/ws").unwrap(),
            "wss://bosun-relay.douni.one:8443"
        );
        assert_eq!(
            expected_origin("wss://bosun-relay.douni.one:80/ws").unwrap(),
            "wss://bosun-relay.douni.one:80"
        );
        assert_eq!(
            expected_origin("ws://127.0.0.1:443/ws").unwrap(),
            "ws://127.0.0.1:443"
        );

        // Loopback ws:// allowed & normalized (127/8, localhost, IPv6 ::1 compressed).
        assert_eq!(
            local_upgrade_relay("ws://127.0.0.1:80").unwrap(),
            "ws://127.0.0.1/ws"
        );
        assert_eq!(
            expected_origin("ws://127.0.0.1:80/ws").unwrap(),
            "ws://127.0.0.1"
        );
        assert_eq!(
            local_upgrade_relay("ws://127.1.2.3:8787/").unwrap(),
            "ws://127.1.2.3:8787/ws"
        );
        assert_eq!(
            expected_origin("ws://LOCALHOST:80/ws").unwrap(),
            "ws://localhost"
        );
        assert_eq!(
            local_upgrade_relay("ws://[0:0:0:0:0:0:0:1]:8787/ws").unwrap(),
            "ws://[::1]:8787/ws"
        );
        assert_eq!(
            expected_origin("ws://[0:0:0:0:0:0:0:1]:80/ws").unwrap(),
            "ws://[::1]"
        );
        // Dot-segment normalization + custom path preservation.
        assert_eq!(
            relay_endpoint("wss://relay.bosun.test/a/../ws").unwrap(),
            "wss://relay.bosun.test/ws"
        );
        assert_eq!(
            relay_endpoint("wss://relay.bosun.test/v1/ws").unwrap(),
            "wss://relay.bosun.test/v1/ws"
        );

        // Rejections: non-TLS non-loopback, wrong schemes, userinfo, query, fragment, whitespace, bad host/port.
        for bad in [
            "",
            " ws://127.0.0.1/ws",
            "wss://bosun-relay.douni.one/ws ",
            "ws://bosun-relay.douni.one/ws",
            "ws://192.168.1.50:8787/ws",
            "ws://10.0.0.1/ws",
            "ws://localhost.evil.com/ws",
            "ws://[fe80::1]:8787/ws",
            "https://bosun-relay.douni.one/ws",
            "http://127.0.0.1/ws",
            "wss://user:pass@bosun-relay.douni.one/ws",
            "wss://bosun-relay.douni.one/ws?token=abc",
            "wss://bosun-relay.douni.one/ws#section",
            "wss://bosun-relay.douni.one:0/ws",
            "wss://bosun-relay.douni.one:70000/ws",
            "wss://bosun-relay.douni.one:abc/ws",
            "ws://127.0.0.999/ws",
            "wss://bosun-relay.douni.one\\ws",
            &format!("wss://bosun-relay.douni.one/{}", "a".repeat(2050)),
        ] {
            let err = local_upgrade_relay(bad).expect_err(&format!("expected reject for {bad:?}"));
            assert_eq!(err.code(), "invalid", "wrong code for {bad:?}");
        }
    }

    #[test]
    fn upgrade_request_payload_validation_matches_wire_rules() {
        let local_acc = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned();
        let remote_acc = "acc_bbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned();
        let other_acc = "acc_cccccccccccccccccccccccccc".to_owned();
        let hash = b64u(&[0x11u8; 32]);

        let base_req = LocalAccountUpgradeRequest {
            action: "prepare".to_owned(),
            account: remote_acc.clone(),
            relay: "wss://bosun-relay.douni.one/ws".to_owned(),
            daemon_instance_id: "inst-1".to_owned(),
            checkpoint: None,
            local_account: local_acc.clone(),
            local_device: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        };
        assert_eq!(
            validate_upgrade_request(&base_req).unwrap().origin(),
            "wss://bosun-relay.douni.one"
        );

        // Invalid action
        let mut r = base_req.clone();
        r.action = "bogus".to_owned();
        assert_eq!(validate_upgrade_request(&r).unwrap_err().code(), "invalid");

        // Invalid account id
        let mut r = base_req.clone();
        r.account = "not_an_account".to_owned();
        assert_eq!(validate_upgrade_request(&r).unwrap_err().code(), "invalid");

        // Same account as local
        let mut r = base_req.clone();
        r.account = local_acc.clone();
        assert_eq!(
            validate_upgrade_request(&r).unwrap_err().code(),
            "wrong_account"
        );

        // Checkpoint supplied on prepare -> invalid
        let mut r = base_req.clone();
        r.checkpoint = Some(ListCheckpoint {
            account: remote_acc.clone(),
            seq: 1,
            hash: hash.clone(),
        });
        assert_eq!(validate_upgrade_request(&r).unwrap_err().code(), "invalid");

        // Commit missing checkpoint -> missing_checkpoint
        let mut r = base_req.clone();
        r.action = "commit".to_owned();
        assert_eq!(
            validate_upgrade_request(&r).unwrap_err().code(),
            "missing_checkpoint"
        );

        // Commit checkpoint for wrong account -> wrong_account
        let mut r = base_req.clone();
        r.action = "commit".to_owned();
        r.checkpoint = Some(ListCheckpoint {
            account: other_acc,
            seq: 4,
            hash: hash.clone(),
        });
        assert_eq!(
            validate_upgrade_request(&r).unwrap_err().code(),
            "wrong_account"
        );

        // Commit with valid checkpoint + non-TLS non-loopback relay -> invalid
        let mut r = base_req.clone();
        r.action = "commit".to_owned();
        r.relay = "ws://evil.example/ws".to_owned();
        r.checkpoint = Some(ListCheckpoint {
            account: remote_acc.clone(),
            seq: 4,
            hash: hash.clone(),
        });
        assert_eq!(validate_upgrade_request(&r).unwrap_err().code(), "invalid");

        // Valid commit
        r.relay = "wss://bosun-relay.douni.one:443".to_owned();
        assert_eq!(
            validate_upgrade_request(&r).unwrap().endpoint(),
            "wss://bosun-relay.douni.one/ws"
        );

        // Valid detach
        let mut r = base_req;
        r.action = "detach".to_owned();
        assert!(validate_upgrade_request(&r).is_ok());
    }

    async fn probe_loopback_tcp_connect() -> bool {
        let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
            return false;
        };
        let Ok(addr) = listener.local_addr() else {
            return false;
        };
        TcpStream::connect(addr).await.is_ok()
    }

    #[test]
    fn blob_upload_url_validation_matches_account_origin_and_path() {
        let blob_id = b64u(&[0x5au8; 32]);
        let wss_relay = parse_relay_url("wss://bosun-relay.douni.one:443/ws").unwrap();
        assert!(validate_blob_upload_url(
            &format!("https://bosun-relay.douni.one/v0/blobs/{blob_id}"),
            &wss_relay,
            &blob_id
        )
        .is_ok());
        assert!(validate_blob_upload_url(
            &format!("https://bosun-relay.douni.one:443/v0/blobs/{blob_id}"),
            &wss_relay,
            &blob_id
        )
        .is_ok());
        // Mismatched scheme, origin, path, query, fragment, userinfo must be rejected.
        for bad in [
            format!("http://bosun-relay.douni.one/v0/blobs/{blob_id}"),
            format!("https://other.example/v0/blobs/{blob_id}"),
            format!("https://bosun-relay.douni.one:8443/v0/blobs/{blob_id}"),
            format!("https://bosun-relay.douni.one/v0/blobs/wrong"),
            format!("https://bosun-relay.douni.one/v0/blobs/{blob_id}?x=1"),
            format!("https://bosun-relay.douni.one/v0/blobs/{blob_id}#f"),
            format!("https://u:p@bosun-relay.douni.one/v0/blobs/{blob_id}"),
        ] {
            assert!(
                validate_blob_upload_url(&bad, &wss_relay, &blob_id).is_err(),
                "expected reject for {bad}"
            );
        }

        let ws_relay = parse_relay_url("ws://127.0.0.1:8787/ws").unwrap();
        assert!(validate_blob_upload_url(
            &format!("http://127.0.0.1:8787/v0/blobs/{blob_id}"),
            &ws_relay,
            &blob_id
        )
        .is_ok());
        assert!(validate_blob_upload_url(
            &format!("https://127.0.0.1:8787/v0/blobs/{blob_id}"),
            &ws_relay,
            &blob_id
        )
        .is_err());
    }

    #[tokio::test]
    async fn duplex_websocket_challenge_origin_rejection_and_valid_auth() {
        let machine = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&machine, None, 1_734_000_000_000).unwrap();
        let expected_ws_origin = "wss://bosun-relay.douni.one";
        let hello = json!({
            "v": 0,
            "t": "hello",
            "account": bundle.account,
            "device": machine.device,
            "mode": "device",
        })
        .to_string();

        // 1. Spoofed challenge origin MUST fail with OriginMismatch and NEVER send `auth`!
        let (client_io, server_io) = tokio::io::duplex(65_536);
        let auth_seen = Arc::new(AtomicBool::new(false));
        let auth_seen_srv = Arc::clone(&auth_seen);
        let srv1 = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(server_io).await.unwrap();
            let _hello = ws.next().await.unwrap().unwrap();
            ws.send(Message::Text(
                json!({
                    "v": 0,
                    "t": "challenge",
                    "nonce": b64u(&random_bytes::<32>()),
                    "relay": "wss://evil-phish.example",
                    "at": 1_734_000_000_000i64,
                })
                .to_string(),
            ))
            .await
            .unwrap();
            while let Some(Ok(msg)) = ws.next().await {
                if let Message::Text(txt) = msg {
                    if txt.contains("\"auth\"") {
                        auth_seen_srv.store(true, Ordering::SeqCst);
                    }
                }
            }
        });
        let (client_ws, _) = tokio_tungstenite::client_async("wss://bosun-relay.douni.one/ws", client_io)
            .await
            .unwrap();
        let (mut c_tx, mut c_rx) = client_ws.split();
        let err = perform_session_handshake(
            &mut c_tx,
            &mut c_rx,
            &hello,
            Some(expected_ws_origin),
            &bundle.account,
            &machine,
            Duration::from_secs(3),
        )
        .await
        .err()
        .expect("spoofed challenge origin must be rejected");
        assert!(matches!(
            err,
            SessionDisconnect::OriginMismatch { ref expected, ref actual }
                if expected == expected_ws_origin && actual == "wss://evil-phish.example"
        ));
        drop(c_tx);
        drop(c_rx);
        let _ = srv1.await;
        assert!(
            !auth_seen.load(Ordering::SeqCst),
            "must never send auth signature when challenge.relay != expected origin"
        );

        // 2. Valid challenge origin signs cleanly, verifies Ed25519 signature, and returns welcome.
        let (client_io2, server_io2) = tokio::io::duplex(65_536);
        let srv_machine = machine.clone();
        let srv_account = bundle.account.clone();
        let srv2 = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(server_io2).await.unwrap();
            let _hello = ws.next().await.unwrap().unwrap();
            let ch = RelayAuthChallenge {
                nonce: b64u(&random_bytes::<32>()),
                relay: expected_ws_origin.to_owned(),
                at: 1_734_000_000_123,
            };
            ws.send(Message::Text(
                json!({
                    "v": 0, "t": "challenge", "nonce": ch.nonce, "relay": ch.relay, "at": ch.at
                })
                .to_string(),
            ))
            .await
            .unwrap();
            let auth_val: Value = match ws.next().await.unwrap().unwrap() {
                Message::Text(t) => serde_json::from_str(&t).unwrap(),
                _ => panic!("expected auth text"),
            };
            assert_eq!(auth_val["t"], "auth");
            let sig = from_b64u_fixed::<64>(auth_val["sig"].as_str().unwrap()).unwrap();
            let digest = relay_auth_digest(&srv_account, &srv_machine.device, &ch).unwrap();
            assert!(ed25519_verify(&srv_machine.sign_public, &digest, &sig));
            ws.send(Message::Text(
                json!({
                    "v": 0,
                    "t": "welcome",
                    "device": srv_machine.device,
                    "online": [srv_machine.device],
                    "metaResume": true,
                    "threadDelete": true,
                })
                .to_string(),
            ))
            .await
            .unwrap();
        });
        let (client_ws2, _) =
            tokio_tungstenite::client_async("wss://bosun-relay.douni.one/ws", client_io2)
                .await
                .unwrap();
        let (mut c_tx2, mut c_rx2) = client_ws2.split();
        let (_, welcome) = perform_session_handshake(
            &mut c_tx2,
            &mut c_rx2,
            &hello,
            Some(expected_ws_origin),
            &bundle.account,
            &machine,
            Duration::from_secs(3),
        )
        .await
        .ok()
        .expect("valid challenge origin should authenticate");
        assert_eq!(welcome.device, machine.device);
        assert!(welcome.meta_resume);
        assert!(welcome.thread_delete);
        let _ = srv2.await;
    }

    #[tokio::test]
    async fn duplex_websocket_pair_list_grant_and_durable_upgrade_persistence() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = BosunPaths::new(tmp.path().join("bosun-home"));
        paths.ensure_dirs().unwrap();
        let machine = create_device(DeviceRole::Machine);

        let local_bundle = create_local_identity_bundle(&machine, None, 1_734_000_000_000).unwrap();
        let broker =
            LocalRelayBroker::new(LocalRelayOptions::new(&paths.home, machine.clone())).unwrap();
        broker
            .seed_local_identity(
                &local_bundle.account,
                &local_bundle.entries,
                &local_bundle.grants,
            )
            .unwrap();

        let remote_bundle =
            create_local_identity_bundle(&machine, None, 1_734_000_100_000).unwrap();
        let mut expected_list = DeviceList::new(&remote_bundle.account).unwrap();
        for e in &remote_bundle.entries {
            expected_list.append(e).unwrap();
        }
        let remote_ckpt = expected_list.checkpoint().unwrap();
        let parsed = parse_relay_url("wss://bosun-relay.douni.one/ws").unwrap();

        // 1. Run `prepare` via perform_local_account_upgrade and verify cryptographic joinRequest.
        let mut ctx = UpgradeContext::new(paths.clone(), machine.clone());
        ctx.broker = Some(Arc::clone(&broker));
        let prep = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "prepare".to_owned(),
                account: remote_bundle.account.clone(),
                relay: "wss://bosun-relay.douni.one:443".to_owned(),
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: None,
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(prep["device"], machine.device);
        let jr: JoinRequest = serde_json::from_value(prep["joinRequest"].clone()).unwrap();
        verify_join_request(&remote_bundle.account, &jr).unwrap();

        // 2. Run `read_pair_device_list_on` + `require_account_grant_on` over real WS duplex stream.
        let (client_io, server_io) = tokio::io::duplex(65_536);
        let srv_entries = remote_bundle.entries.clone();
        let srv_grants = remote_bundle.grants.clone();
        let srv_acc = remote_bundle.account.clone();
        let srv_dev = machine.device.clone();
        let srv_ckpt = remote_ckpt.clone();
        let srv_origin = parsed.origin();
        let srv = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(server_io).await.unwrap();
            let _ = ws.next().await.unwrap().unwrap(); // hello
            ws.send(Message::Text(
                json!({
                    "v": 0, "t": "challenge",
                    "nonce": b64u(&random_bytes::<32>()),
                    "relay": srv_origin,
                    "at": 1_734_000_100_000i64,
                })
                .to_string(),
            ))
            .await
            .unwrap();
            let _ = ws.next().await.unwrap().unwrap(); // auth
            ws.send(Message::Text(
                json!({ "v": 0, "t": "welcome", "device": srv_dev, "online": [] }).to_string(),
            ))
            .await
            .unwrap();
            // Also inject unsolicited traffic (`mailbox_end`) that must be safely discarded.
            ws.send(Message::Text(
                json!({ "v": 0, "t": "mailbox_end", "count": 0 }).to_string(),
            ))
            .await
            .unwrap();

            while let Some(Ok(Message::Text(txt))) = ws.next().await {
                let v: Value = serde_json::from_str(&txt).unwrap();
                match v["t"].as_str().unwrap_or_default() {
                    "devs" => {
                        for e in &srv_entries {
                            ws.send(Message::Text(e.to_string())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({
                                "v": 0, "t": "devs_end", "account": srv_acc,
                                "after": 0, "count": srv_entries.len(), "next": srv_entries.len(),
                                "more": false, "head": { "seq": srv_ckpt.seq, "hash": srv_ckpt.hash }
                            })
                            .to_string(),
                        ))
                        .await
                        .unwrap();
                    }
                    "grants" => {
                        for g in &srv_grants {
                            ws.send(Message::Text(g.to_string())).await.unwrap();
                        }
                        ws.send(Message::Text(
                            json!({
                                "v": 0, "t": "grants_end", "to": srv_dev, "scope": srv_acc,
                                "count": srv_grants.len(), "next": srv_grants.len(), "more": false
                            })
                            .to_string(),
                        ))
                        .await
                        .unwrap();
                    }
                    _ => {}
                }
            }
        });
        let (client_ws, _) = tokio_tungstenite::client_async(parsed.endpoint(), client_io)
            .await
            .unwrap();
        let mut sock = RemoteUpgradeSocket::handshake_on_stream(
            client_ws,
            parsed.clone(),
            &remote_bundle.account,
            &machine,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        let verified_list =
            read_pair_device_list_on(&mut sock, &remote_bundle.account, &remote_ckpt)
                .await
                .unwrap();
        assert_eq!(verified_list.checkpoint().unwrap(), remote_ckpt);
        require_account_grant_on(&mut sock, &verified_list, &machine)
            .await
            .unwrap();
        sock.close().await;
        let _ = srv.await;

        // 3. Persist commit + verify config.json + local_relay_state + broker + detach!
        persist_upgrade_commit(
            &ctx,
            &remote_bundle.account,
            &parsed.endpoint(),
            &remote_ckpt,
            &verified_list,
            &local_bundle.account,
        )
        .unwrap();

        let cfg = read_config(&paths).unwrap().unwrap();
        assert_eq!(cfg.account_id.as_deref(), Some(remote_bundle.account.as_str()));
        assert_eq!(cfg.relay.as_deref(), Some("wss://bosun-relay.douni.one/ws"));
        assert!(broker.is_local_mode());
        assert_eq!(
            broker.active_account().as_deref(),
            Some(local_bundle.account.as_str())
        );
        assert_eq!(
            broker.attached_account().as_deref(),
            Some(remote_bundle.account.as_str())
        );
        assert_eq!(
            broker.pair_relay().as_deref(),
            Some("wss://bosun-relay.douni.one/ws")
        );

        // Verify collect_local_migration_bundle picks up stored devs + local blobs cleanly.
        let blob_id = b64u(&[0x77u8; 32]);
        fs::create_dir_all(paths.home.join("blobs")).unwrap();
        fs::write(paths.home.join("blobs").join(format!("{blob_id}.enc")), b"ciphertext").unwrap();
        let collected =
            collect_local_migration_bundle(&paths.home, &remote_bundle.account, false).unwrap();
        assert_eq!(collected.devs.len(), remote_bundle.entries.len());
        assert_eq!(collected.blobs.len(), 1);
        assert_eq!(collected.blobs[0].0, blob_id);

        // Detach restores local mode & clears remote relay.
        let det = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "detach".to_owned(),
                account: remote_bundle.account.clone(),
                relay: "wss://bosun-relay.douni.one/ws".to_owned(),
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: None,
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(det, json!({ "device": machine.device }));
        let cfg_after = read_config(&paths).unwrap().unwrap();
        assert!(cfg_after.relay.is_none());
        assert_eq!(
            cfg_after.account_id.as_deref(),
            Some(local_bundle.account.as_str())
        );
    }

    #[tokio::test]
    async fn duplex_websocket_full_migration_uploads_all_entity_types() {
        let machine = create_device(DeviceRole::Machine);
        let bundle_id = create_local_identity_bundle(&machine, None, 1_734_000_000_000).unwrap();
        let mut list = DeviceList::new(&bundle_id.account).unwrap();
        for e in &bundle_id.entries {
            list.append(e).unwrap();
        }
        let parsed = parse_relay_url("wss://bosun-relay.douni.one/ws").unwrap();
        let thread_id = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let thread_key = [0x22u8; 32];
        let (rec_env, _) = build_record(
            thread_id,
            0,
            1,
            &genesis_hash(),
            &json!({
                "item": "itm_1",
                "kind": "user_message",
                "ts": 1_734_000_000_500i64,
                "status": "completed",
                "data": { "text": "hello" }
            }),
            "k1",
            &thread_key,
            &machine,
            None,
        )
        .unwrap();
        let disc_env = build_discovery(
            &bundle_id.account,
            &machine,
            1,
            "k1",
            &bundle_id.account_key_secret,
            &json!({ "name": "box", "at": 1_734_000_000_600i64, "runtimes": [] }),
            None,
        )
        .unwrap();
        let del_desc = ThreadDescriptor::new(&bundle_id.account, &machine.device).unwrap();
        let del_marker = sign_thread_deleted(
            &list,
            &machine,
            &del_desc.thread,
            &del_desc.nonce,
            ThreadDeletionHead {
                epoch: 0,
                seq: 1,
                hash: b64u(&[0x44u8; 32]),
            },
        )
        .unwrap();
        let blob_id = b64u(&[0x66u8; 32]);

        let mig = LocalMigrationBundle {
            devs: bundle_id.entries.clone(),
            grants: bundle_id.grants.clone(),
            accts: vec![json!({ "v": 0, "t": "acct", "account": bundle_id.account, "slot": "slt_aaaaaaaaaaaaaaaaaaaaaaaaaa", "rev": 1 })],
            discs: vec![serde_json::to_value(&disc_env).unwrap()],
            records: vec![serde_json::to_value(&rec_env).unwrap()],
            metas: vec![json!({ "v": 0, "t": "meta", "thread": thread_id, "key": "k1" })],
            deletions: vec![del_marker],
            blobs: vec![(blob_id.clone(), b"already-present-blob".to_vec())],
        };

        let (client_io, server_io) = tokio::io::duplex(65_536);
        let srv_origin = parsed.origin();
        let srv_dev = machine.device.clone();
        let srv = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(server_io).await.unwrap();
            let _ = ws.next().await.unwrap().unwrap();
            ws.send(Message::Text(
                json!({
                    "v": 0, "t": "challenge",
                    "nonce": b64u(&random_bytes::<32>()),
                    "relay": srv_origin,
                    "at": 1_734_000_000_000i64,
                })
                .to_string(),
            ))
            .await
            .unwrap();
            let _ = ws.next().await.unwrap().unwrap();
            ws.send(Message::Text(
                json!({ "v": 0, "t": "welcome", "device": srv_dev, "online": [] }).to_string(),
            ))
            .await
            .unwrap();

            while let Some(Ok(msg)) = ws.next().await {
                match msg {
                    Message::Ping(p) => {
                        ws.send(Message::Pong(p)).await.unwrap();
                    }
                    Message::Text(txt) => {
                        let v: Value = serde_json::from_str(&txt).unwrap();
                        match v["t"].as_str().unwrap_or_default() {
                            "dev" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "dev_appended", "seq": v["seq"] }).to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            "grant" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "granted", "duplicate": false }).to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            "acct" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "acct_stored", "duplicate": false }).to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            "disc" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "disc_stored", "seq": v["seq"] }).to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            "blob_put" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "blob_exists", "id": v["id"], "blob": v["blob"] })
                                        .to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            "rec" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "appended", "thread": v["thread"], "epoch": v["epoch"], "seq": v["seq"] })
                                        .to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            "meta" => {
                                // Intentionally omit meta_stored to exercise Ping/Pong barrier path.
                            }
                            "thread_deleted" => {
                                ws.send(Message::Text(
                                    json!({ "v": 0, "t": "thread_delete_state", "thread": v["thread"], "state": "purged" })
                                        .to_string(),
                                ))
                                .await
                                .unwrap();
                            }
                            _ => {}
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        });

        let (client_ws, _) = tokio_tungstenite::client_async(parsed.endpoint(), client_io)
            .await
            .unwrap();
        let mut sock = RemoteUpgradeSocket::handshake_on_stream(
            client_ws,
            parsed,
            &bundle_id.account,
            &machine,
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        let report = migrate_local_state_on(&mut sock, &bundle_id.account, &mig, Duration::from_secs(3))
            .await
            .unwrap();
        sock.close().await;
        let _ = srv.await;

        assert_eq!(report.devs_uploaded, bundle_id.entries.len());
        assert_eq!(report.grants_uploaded, bundle_id.grants.len());
        assert_eq!(report.accts_uploaded, 1);
        assert_eq!(report.discs_uploaded, 1);
        assert_eq!(report.blobs_existed, 1);
        assert_eq!(report.blobs_uploaded, 0);
        assert_eq!(report.records_uploaded, 1);
        assert_eq!(report.metas_uploaded, 1);
        assert_eq!(report.deletions_uploaded, 1);
    }

    #[tokio::test]
    async fn remote_relay_session_checks_challenge_origin_and_reconnects_with_reset() {
        if !probe_loopback_tcp_connect().await {
            // Skip gracefully when the host sandbox blocks loopback TCP connect (EPERM).
            return;
        }
        let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let relay_url = format!("ws://127.0.0.1:{port}/ws");
        let true_origin = format!("ws://127.0.0.1:{port}");
        let machine = create_device(DeviceRole::Machine);
        let bundle = create_local_identity_bundle(&machine, None, 1_734_000_000_000).unwrap();

        // Phase 1: Mock server sends spoofed challenge origin -> client MUST NOT send `auth`!
        let auth_seen_on_spoof = Arc::new(AtomicBool::new(false));
        let spoof_flag = Arc::clone(&auth_seen_on_spoof);
        let spoof_conn_count = Arc::new(AtomicUsize::new(0));
        let conn_counter = Arc::clone(&spoof_conn_count);
        let machine_for_srv = machine.clone();
        let account_for_srv = bundle.account.clone();
        let origin_for_srv = true_origin.clone();

        let server_task = tokio::spawn(async move {
            // Connection 1: spoofed origin -> expect client closes without sending auth.
            if let Ok((tcp, _)) = listener.accept().await {
                conn_counter.fetch_add(1, Ordering::SeqCst);
                if let Ok(mut ws) = tokio_tungstenite::accept_async(tcp).await {
                    let _ = ws.next().await; // hello
                    let ch = json!({
                        "v": 0,
                        "t": "challenge",
                        "nonce": b64u(&random_bytes::<32>()),
                        "relay": "wss://spoofed.evil.example",
                        "at": 1_734_000_000_000i64,
                    });
                    let _ = ws.send(Message::Text(ch.to_string())).await;
                    if let Some(Ok(Message::Text(txt))) = ws.next().await {
                        if txt.contains("\"auth\"") {
                            spoof_flag.store(true, Ordering::SeqCst);
                        }
                    }
                }
            }

            // Connections 2 & 3: valid origin -> verify Ed25519 signature, send welcome + frame,
            // force drop on connection 2 so client reconnects cleanly on connection 3.
            for attempt in 2..=3usize {
                let Ok((tcp, _)) = listener.accept().await else {
                    break;
                };
                conn_counter.fetch_add(1, Ordering::SeqCst);
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let hello_msg = match ws.next().await.unwrap().unwrap() {
                    Message::Text(t) => serde_json::from_str::<Value>(&t).unwrap(),
                    _ => panic!("expected hello text"),
                };
                assert_eq!(hello_msg["t"], "hello");
                assert_eq!(hello_msg["device"], machine_for_srv.device);

                let ch = RelayAuthChallenge {
                    nonce: b64u(&random_bytes::<32>()),
                    relay: origin_for_srv.clone(),
                    at: 1_734_000_000_000 + attempt as i64,
                };
                ws.send(Message::Text(
                    json!({
                        "v": 0,
                        "t": "challenge",
                        "nonce": ch.nonce,
                        "relay": ch.relay,
                        "at": ch.at,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();

                let auth_msg = match ws.next().await.unwrap().unwrap() {
                    Message::Text(t) => serde_json::from_str::<Value>(&t).unwrap(),
                    _ => panic!("expected auth text"),
                };
                assert_eq!(auth_msg["t"], "auth");
                let sig = from_b64u_fixed::<64>(auth_msg["sig"].as_str().unwrap()).unwrap();
                let digest =
                    relay_auth_digest(&account_for_srv, &machine_for_srv.device, &ch).unwrap();
                assert!(ed25519_verify(&machine_for_srv.sign_public, &digest, &sig));

                ws.send(Message::Text(
                    json!({
                        "v": 0,
                        "t": "welcome",
                        "device": machine_for_srv.device,
                        "online": [machine_for_srv.device],
                        "metaResume": true,
                        "threadDelete": true,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
                ws.send(Message::Text(
                    json!({
                        "v": 0,
                        "t": "mailbox_end",
                        "count": 0,
                    })
                    .to_string(),
                ))
                .await
                .unwrap();

                if attempt == 2 {
                    // Simulate service restart (1012) to trigger fast reconnect + session reset.
                    let _ = ws
                        .send(Message::Close(Some(CloseFrame {
                            code: CloseCode::from(1012u16),
                            reason: Cow::Borrowed("restart"),
                        })))
                        .await;
                } else {
                    // Echo one outbound message back before closing on test shutdown.
                    if let Some(Ok(Message::Text(echo))) = ws.next().await {
                        let _ = ws.send(Message::Text(echo)).await;
                    }
                    let _ = ws.next().await;
                }
            }
        });

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut opts = RemoteRelayOptions::new(&relay_url, &bundle.account, machine.clone());
        opts.initial_backoff = Duration::from_millis(60);
        opts.max_backoff = Duration::from_millis(120);
        opts.handshake_timeout = Duration::from_secs(3);

        let session = RemoteRelaySession::start(opts, shutdown_rx).unwrap();
        let mut status_rx = session.status_rx();
        let mut reset_rx = session.session_reset_rx();
        let (mut in_proc, handle) = session.into_in_process_client();

        // Expect ChallengeOriginMismatch on connection 1.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if matches!(
                    *status_rx.borrow(),
                    RemoteRelayStatus::ChallengeOriginMismatch { .. }
                ) {
                    break;
                }
                status_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("expected ChallengeOriginMismatch status");
        assert!(
            !auth_seen_on_spoof.load(Ordering::SeqCst),
            "must never sign challenge with mismatched origin"
        );

        // Expect connection 2 to authenticate (generation 1) and then reconnect (generation 2).
        tokio::time::timeout(Duration::from_secs(4), async {
            while *reset_rx.borrow() < 2 {
                reset_rx.changed().await.unwrap();
            }
        })
        .await
        .expect("expected reconnect to bump session generation to 2");

        // Drain initial welcome/mailbox_end lines and verify roundtrip over InProcessRelayClient.
        in_proc
            .send_json(&json!({ "v": 0, "t": "ping_probe", "seq": 42 }))
            .unwrap();
        let echoed = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let val = in_proc.recv_json().await.unwrap().unwrap();
                if val.get("t").and_then(Value::as_str) == Some("ping_probe") {
                    break val;
                }
            }
        })
        .await
        .expect("expected echoed frame on reconnected session");
        assert_eq!(echoed["seq"], 42);

        let _ = shutdown_tx.send(true);
        handle.shutdown().await;
        let _ = server_task.await;
    }

    #[tokio::test]
    async fn end_to_end_local_account_upgrade_prepare_commit_migration_and_detach() {
        if !probe_loopback_tcp_connect().await {
            // Skip gracefully when the host sandbox blocks loopback TCP connect (EPERM).
            return;
        }
        let Ok(ws_listener) = TcpListener::bind("127.0.0.1:0").await else {
            return;
        };
        let port = ws_listener.local_addr().unwrap().port();
        let relay_url = format!("ws://127.0.0.1:{port}/ws");
        let expected_ws_origin = format!("ws://127.0.0.1:{port}");

        let tmp = tempfile::tempdir().unwrap();
        let paths = BosunPaths::new(tmp.path().join("bosun-home"));
        paths.ensure_dirs().unwrap();
        let machine = create_device(DeviceRole::Machine);

        // 1. Seed a local-mode broker + config.json.
        let local_bundle = create_local_identity_bundle(&machine, None, 1_734_000_000_000).unwrap();
        let broker = LocalRelayBroker::new(LocalRelayOptions::new(&paths.home, machine.clone()))
            .unwrap();
        broker
            .seed_local_identity(&local_bundle.account, &local_bundle.entries, &local_bundle.grants)
            .unwrap();
        assert!(broker.is_local_mode());
        let mut init_cfg = load_or_create_config(&paths, &machine).unwrap();
        init_cfg.account_id = Some(local_bundle.account.clone());
        save_config(&paths, &init_cfg).unwrap();

        // 2. Build the remote signed-in account bundle + migration items (record, disc, blob, deletion).
        let remote_bundle = create_local_identity_bundle(&machine, None, 1_734_000_100_000).unwrap();
        let mut remote_list = DeviceList::new(&remote_bundle.account).unwrap();
        for e in &remote_bundle.entries {
            remote_list.append(e).unwrap();
        }
        let remote_ckpt = remote_list.checkpoint().unwrap();

        let blob_bytes = b"encrypted-blob-payload-0123456789abcdef".to_vec();
        let blob_id = b64u(&[0x5au8; 32]);
        let thread_id = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let thread_key = [0x33u8; 32];
        let (rec_env, _) = build_record(
            thread_id,
            0,
            1,
            &genesis_hash(),
            &json!({
                "item": "itm_1",
                "kind": "user_message",
                "ts": 1_734_000_100_500i64,
                "status": "completed",
                "data": { "text": "migrated thread" }
            }),
            "k1",
            &thread_key,
            &machine,
            None,
        )
        .unwrap();
        let disc_env = build_discovery(
            &remote_bundle.account,
            &machine,
            1,
            "k1",
            &remote_bundle.account_key_secret,
            &json!({ "name": "workstation", "at": 1_734_000_100_600i64, "runtimes": [] }),
            None,
        )
        .unwrap();
        let del_desc = ThreadDescriptor::new(&remote_bundle.account, &machine.device).unwrap();
        let del_marker = sign_thread_deleted(
            &remote_list,
            &machine,
            &del_desc.thread,
            &del_desc.nonce,
            ThreadDeletionHead {
                epoch: 0,
                seq: 1,
                hash: b64u(&[0x44u8; 32]),
            },
        )
        .unwrap();

        // Mock remote relay server serving both WS (`/ws`) and HTTP PUT (`/v0/blobs/{id}`) on the same port!
        let srv_entries = remote_bundle.entries.clone();
        let srv_grants = remote_bundle.grants.clone();
        let srv_account = remote_bundle.account.clone();
        let srv_machine = machine.clone();
        let srv_ckpt = remote_ckpt.clone();
        let srv_origin = expected_ws_origin.clone();
        let srv_blob_id = blob_id.clone();
        let srv_expected_ticket = b64u(&[0x99u8; 32]);
        let received_blob = Arc::new(Mutex::new(Option::<Vec<u8>>::None));
        let received_blob_srv = Arc::clone(&received_blob);
        let received_counts = Arc::new(Mutex::new((0usize, 0usize, 0usize, 0usize)));
        let counts_srv = Arc::clone(&received_counts);

        let mock_server = tokio::spawn(async move {
            // Expect 4 TCP connections:
            // 1. read_pair_device_list (WS)
            // 2. require_account_grant (WS)
            // 3. migrate_local_state_to_remote (WS)
            // 4. HTTP PUT /v0/blobs/{id}
            let mut handles = Vec::new();
            for _ in 0..4 {
                let Ok((mut tcp, _)) = ws_listener.accept().await else {
                    break;
                };
                let srv_entries = srv_entries.clone();
                let srv_grants = srv_grants.clone();
                let srv_account = srv_account.clone();
                let srv_machine = srv_machine.clone();
                let srv_ckpt = srv_ckpt.clone();
                let srv_origin = srv_origin.clone();
                let srv_blob_id = srv_blob_id.clone();
                let srv_ticket = srv_expected_ticket.clone();
                let received_blob_srv = Arc::clone(&received_blob_srv);
                let counts_srv = Arc::clone(&counts_srv);

                handles.push(tokio::spawn(async move {
                    let mut peek = [0u8; 4];
                    if tcp.peek(&mut peek).await.is_err() {
                        return;
                    }
                    if &peek == b"PUT " {
                        let mut data = Vec::new();
                        let mut buf = [0u8; 4096];
                        let hdr_end = loop {
                            let n = tcp.read(&mut buf).await.unwrap_or(0);
                            if n == 0 {
                                break data.windows(4).position(|w| w == b"\r\n\r\n").expect("http header end");
                            }
                            data.extend_from_slice(&buf[..n]);
                            if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                                break pos;
                            }
                        };
                        let headers = std::str::from_utf8(&data[..hdr_end]).unwrap().to_owned();
                        assert!(headers.starts_with(&format!("PUT /v0/blobs/{srv_blob_id} HTTP/1.1")));
                        assert!(headers.contains(&format!("Authorization: Bosun-Ticket {srv_ticket}")));
                        let content_len: usize = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                if k.eq_ignore_ascii_case("content-length") {
                                    v.trim().parse().ok()
                                } else {
                                    None
                                }
                            })
                            .unwrap_or(0);
                        while data.len() < hdr_end + 4 + content_len {
                            let n = tcp.read(&mut buf).await.unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            data.extend_from_slice(&buf[..n]);
                        }
                        let body = data[hdr_end + 4..hdr_end + 4 + content_len].to_vec();
                        *received_blob_srv.lock().unwrap() = Some(body);
                        let _ = tcp
                            .write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                        let _ = tcp.shutdown().await;
                        return;
                    }

                    let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                    let _hello = ws.next().await.unwrap().unwrap();
                    let ch = RelayAuthChallenge {
                        nonce: b64u(&random_bytes::<32>()),
                        relay: srv_origin.clone(),
                        at: 1_734_000_100_000,
                    };
                    ws.send(Message::Text(
                        json!({
                            "v": 0, "t": "challenge", "nonce": ch.nonce, "relay": ch.relay, "at": ch.at
                        })
                        .to_string(),
                    ))
                    .await
                    .unwrap();
                    let auth_txt = match ws.next().await.unwrap().unwrap() {
                        Message::Text(t) => serde_json::from_str::<Value>(&t).unwrap(),
                        _ => panic!("expected auth"),
                    };
                    let sig = from_b64u_fixed::<64>(auth_txt["sig"].as_str().unwrap()).unwrap();
                    let digest = relay_auth_digest(&srv_account, &srv_machine.device, &ch).unwrap();
                    assert!(ed25519_verify(&srv_machine.sign_public, &digest, &sig));

                    ws.send(Message::Text(
                        json!({
                            "v": 0, "t": "welcome", "device": srv_machine.device, "online": []
                        })
                        .to_string(),
                    ))
                    .await
                    .unwrap();

                    while let Some(Ok(msg)) = ws.next().await {
                        match msg {
                            Message::Text(txt) => {
                                let v: Value = serde_json::from_str(&txt).unwrap();
                                match v["t"].as_str().unwrap_or_default() {
                                    "devs" => {
                                        for e in &srv_entries {
                                            ws.send(Message::Text(e.to_string())).await.unwrap();
                                        }
                                        ws.send(Message::Text(
                                            json!({
                                                "v": 0,
                                                "t": "devs_end",
                                                "account": srv_account,
                                                "after": 0,
                                                "count": srv_entries.len(),
                                                "next": srv_entries.len(),
                                                "more": false,
                                                "head": { "seq": srv_ckpt.seq, "hash": srv_ckpt.hash },
                                            })
                                            .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    "grants" => {
                                        for g in &srv_grants {
                                            ws.send(Message::Text(g.to_string())).await.unwrap();
                                        }
                                        ws.send(Message::Text(
                                            json!({
                                                "v": 0,
                                                "t": "grants_end",
                                                "to": srv_machine.device,
                                                "scope": srv_account,
                                                "count": srv_grants.len(),
                                                "next": srv_grants.len(),
                                                "more": false,
                                            })
                                            .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    "disc" => {
                                        counts_srv.lock().unwrap().0 += 1;
                                        ws.send(Message::Text(
                                            json!({ "v": 0, "t": "disc_stored", "seq": v["seq"] })
                                                .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    "blob_put" => {
                                        let id = v["id"].as_str().unwrap();
                                        let blob = v["blob"].as_str().unwrap();
                                        ws.send(Message::Text(
                                            json!({
                                                "v": 0,
                                                "t": "blob_put_ticket",
                                                "id": id,
                                                "blob": blob,
                                                "ticket": srv_ticket,
                                                "url": format!("http://127.0.0.1:{port}/v0/blobs/{blob}"),
                                                "expiresAt": 1_734_000_500_000i64,
                                            })
                                            .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    "blob_commit" => {
                                        counts_srv.lock().unwrap().1 += 1;
                                        ws.send(Message::Text(
                                            json!({
                                                "v": 0,
                                                "t": "blob_committed",
                                                "id": v["id"],
                                                "blob": v["blob"],
                                            })
                                            .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    "rec" => {
                                        counts_srv.lock().unwrap().2 += 1;
                                        ws.send(Message::Text(
                                            json!({
                                                "v": 0,
                                                "t": "appended",
                                                "thread": v["thread"],
                                                "epoch": v["epoch"],
                                                "seq": v["seq"],
                                            })
                                            .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    "thread_deleted" => {
                                        counts_srv.lock().unwrap().3 += 1;
                                        ws.send(Message::Text(
                                            json!({
                                                "v": 0,
                                                "t": "thread_delete_state",
                                                "thread": v["thread"],
                                                "state": "purged",
                                            })
                                            .to_string(),
                                        ))
                                        .await
                                        .unwrap();
                                    }
                                    _ => {}
                                }
                            }
                            Message::Ping(p) => {
                                let _ = ws.send(Message::Pong(p)).await;
                            }
                            Message::Close(_) => break,
                            _ => {}
                        }
                    }
                }));
            }
            for h in handles {
                let _ = h.await;
            }
        });

        let upgraded_cb_fired = Arc::new(AtomicBool::new(false));
        let cb_flag = Arc::clone(&upgraded_cb_fired);

        let mut ctx = UpgradeContext::new(paths.clone(), machine.clone());
        ctx.broker = Some(Arc::clone(&broker));
        ctx.rpc_timeout = Duration::from_secs(5);
        ctx.migration_bundle = Some(LocalMigrationBundle {
            discs: vec![serde_json::to_value(&disc_env).unwrap()],
            records: vec![serde_json::to_value(&rec_env).unwrap()],
            deletions: vec![del_marker],
            blobs: vec![(blob_id.clone(), blob_bytes.clone())],
            ..Default::default()
        });
        ctx.on_upgraded = Some(Arc::new(move |info| {
            assert_eq!(info.migration.discs_uploaded, 1);
            assert_eq!(info.migration.blobs_uploaded, 1);
            assert_eq!(info.migration.records_uploaded, 1);
            assert_eq!(info.migration.deletions_uploaded, 1);
            cb_flag.store(true, Ordering::SeqCst);
        }));

        // Step A: `prepare`
        let prep_reply = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "prepare".to_owned(),
                account: remote_bundle.account.clone(),
                relay: relay_url.clone(),
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: None,
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(prep_reply["device"], machine.device);
        let jr: JoinRequest = serde_json::from_value(prep_reply["joinRequest"].clone()).unwrap();
        verify_join_request(&remote_bundle.account, &jr).unwrap();

        // Step B: `commit`
        let commit_reply = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "commit".to_owned(),
                account: remote_bundle.account.clone(),
                relay: relay_url.clone(),
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: Some(remote_ckpt.clone()),
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(commit_reply, json!({ "device": machine.device }));
        assert!(upgraded_cb_fired.load(Ordering::SeqCst));

        mock_server.await.unwrap();
        assert_eq!(received_blob.lock().unwrap().as_deref(), Some(blob_bytes.as_slice()));
        assert_eq!(*received_counts.lock().unwrap(), (1, 1, 1, 1));

        // Verify persisted config.json and local_relay_state!
        let saved_cfg = read_config(&paths).unwrap().unwrap();
        assert_eq!(saved_cfg.account_id.as_deref(), Some(remote_bundle.account.as_str()));
        assert_eq!(saved_cfg.relay.as_deref(), Some(relay_url.as_str()));
        assert!(broker.is_local_mode());
        assert_eq!(broker.active_account().as_deref(), Some(local_bundle.account.as_str()));
        assert_eq!(
            broker.attached_account().as_deref(),
            Some(remote_bundle.account.as_str())
        );
        assert_eq!(broker.pair_relay().as_deref(), Some(relay_url.as_str()));

        // Step C: `detach` with wrong relay fails `wrong_account`.
        let bad_detach = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "detach".to_owned(),
                account: remote_bundle.account.clone(),
                relay: "wss://other-relay.bosun.test/ws".to_owned(),
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: None,
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(bad_detach.code(), "wrong_account");

        // Step D: `detach` with matching relay succeeds and restores local mode.
        let detach_reply = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "detach".to_owned(),
                account: remote_bundle.account.clone(),
                relay: relay_url.clone(),
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: None,
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(detach_reply, json!({ "device": machine.device }));
        let restored_cfg = read_config(&paths).unwrap().unwrap();
        assert!(restored_cfg.relay.is_none());
        assert_eq!(restored_cfg.account_id.as_deref(), Some(local_bundle.account.as_str()));

        // Second detach when not attached returns `{}`.
        let idempotent_detach = perform_local_account_upgrade(
            &ctx,
            LocalAccountUpgradeRequest {
                action: "detach".to_owned(),
                account: remote_bundle.account.clone(),
                relay: relay_url,
                daemon_instance_id: broker.daemon_instance_id().to_owned(),
                checkpoint: None,
                local_account: local_bundle.account.clone(),
                local_device: machine.device.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(idempotent_detach, json!({}));
    }

    #[test]
    fn device_direct_bridge_prefers_local_and_fails_over_to_remote() {
        let machine = create_device(DeviceRole::Machine);
        let client = create_device(DeviceRole::Client);

        let (local_tx, mut local_rx) = mpsc::unbounded_channel();
        let (remote_tx, mut remote_rx) = mpsc::unbounded_channel();
        let (status_tx, status_rx) = watch::channel(RemoteRelayStatus::Connected {
            generation: 1,
            welcome: RemoteWelcomeInfo {
                device: machine.device.clone(),
                online: vec![client.device.clone()],
                meta_resume: true,
                meta_compact: false,
                thread_delete: true,
                push: false,
                relay_transport: false,
                min_relay_transport_version: None,
                relay_origin: None,
            },
        });

        let bridge = DeviceDirectBridge::new(
            machine.device.clone(),
            local_tx,
            remote_tx,
            status_rx,
        );
        bridge.observe_presence(
            DirectRouteTarget::Local,
            &json!({ "v": 0, "t": "welcome", "online": [client.device] }),
        );
        bridge.observe_presence(
            DirectRouteTarget::Remote,
            &json!({ "v": 0, "t": "welcome", "online": [client.device] }),
        );

        let direct_id = format!("pty_{}", b64u(&random_bytes::<16>()));
        let cmd = build_command(
            &machine,
            &client.device,
            &client.box_public,
            &direct_id,
            &json!({ "op": "terminal_data", "data": "aGk" }),
            None,
            None,
        )
        .unwrap();
        let direct_raw = json!({ "v": 0, "t": "device_direct", "cmd": cmd }).to_string();

        // Prefers local Unix socket when peer is locally online.
        assert_eq!(
            bridge.route_outbound_direct(&direct_raw).unwrap(),
            DirectRouteTarget::Local
        );
        assert_eq!(local_rx.try_recv().unwrap(), direct_raw);

        // Fails over to remote WSS on `direct_unavailable`, bounded to once per ID.
        assert_eq!(
            bridge
                .failover_after_unavailable(&direct_raw, DirectRouteTarget::Local)
                .unwrap(),
            DirectRouteTarget::Remote
        );
        assert_eq!(remote_rx.try_recv().unwrap(), direct_raw);
        assert_eq!(
            bridge
                .failover_after_unavailable(&direct_raw, DirectRouteTarget::Local)
                .unwrap_err()
                .code(),
            "direct_unavailable"
        );

        // Non-direct command IDs and oversize frames are rejected.
        let bad_cmd = build_command(
            &machine,
            &client.device,
            &client.box_public,
            "cmd_not_direct",
            &json!({ "op": "send" }),
            None,
            None,
        )
        .unwrap();
        let bad_raw = json!({ "v": 0, "t": "device_direct", "cmd": bad_cmd }).to_string();
        assert_eq!(
            validate_device_direct_frame(&bad_raw).unwrap_err().code(),
            "invalid"
        );

        // When local peer disconnects, routes directly to remote; when remote disconnects too, returns direct_unavailable.
        bridge.observe_presence(
            DirectRouteTarget::Local,
            &json!({ "v": 0, "t": "presence", "device": client.device, "online": false }),
        );
        assert_eq!(
            bridge.route_outbound_direct(&direct_raw).unwrap(),
            DirectRouteTarget::Remote
        );
        assert_eq!(remote_rx.try_recv().unwrap(), direct_raw);

        let _ = status_tx.send(RemoteRelayStatus::Disconnected {
            close_code: None,
            reason: "drop".to_owned(),
        });
        assert_eq!(
            bridge.route_outbound_direct(&direct_raw).unwrap_err().code(),
            "direct_unavailable"
        );
    }
}
