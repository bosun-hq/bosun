//! Live Bosun Relay WebSocket client (`tokio-tungstenite` + `rustls`), implementing the
//! `apps/account` / `apps/relay` wire protocol:
//! `hello` -> `challenge` -> signed `auth` (`relay_auth_response`) -> `welcome` ->
//! `devs` sync, `grants` fetch, `discs` discovery, `sub` thread catch-up/live streaming,
//! `cmd` submission + `ack`, and exponential backoff reconnection.

#[cfg(unix)]
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use bosun_crypto::{
    AccountKeys, account_from_entropy, b64u, ed25519_sign, from_b64u_fixed, key_commit,
    parse_recovery_code, random_bytes,
};
use bosun_protocol::{
    CommandEnvelope, CommittedKey, CutoffItem, DeviceIdentity, DeviceList, DeviceRole, JoinRequest,
    ListCheckpoint, MetaEnvelope, MetaStreamCursor, RelayAuthChallenge, RelayAuthMode,
    StoredDevice, build_add_entry, build_command, build_genesis_entry, build_grant,
    build_key_active_entry, build_key_entry, build_revoke_entry, committed_account_key,
    create_device, entry_hash, export_device, import_device, join_request, open_command,
    open_escrow_grant, open_grant, parse_meta_stream_cursor, relay_auth_digest,
    relay_auth_response, verify_recovery_keys,
};
use chrono::Utc;
use zeroize::{Zeroize, Zeroizing};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
#[cfg(unix)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{connect_async, tungstenite::{Message, protocol::CloseFrame}};
use tracing::{debug, warn};
use url::Url;

#[cfg(unix)]
use crate::credentials::{CredentialKey, CredentialStore};
#[cfg(unix)]
use crate::editor;
use lane::LaneEvent;
use subscription_pacer::SubscriptionPacer;

/// A shorter session with the daemon counts as a failed one.
#[cfg(unix)]
const STABLE_AFTER: Duration = Duration::from_secs(10);

#[cfg(unix)]
mod account_link;
mod lane;
mod subscription_pacer;
#[cfg(unix)]
pub use account_link::spawn_account_link;

#[derive(Debug, Error)]
pub enum RelayError {
    #[error("Invalid relay URL: {0}")]
    InvalidUrl(String),
    #[error("WebSocket transport error: {0}")]
    Transport(String),
    #[error("Relay authentication failed: {0}")]
    AuthFailed(String),
    #[error("Protocol error: {0}")]
    Protocol(String),
    #[error("Crypto/envelope error: {0}")]
    Crypto(String),
    /// The server takes this device no more (`revoked`), or nobody of its account (`disabled`).
    #[error("Relay refused this device: {0}")]
    Refused(&'static str),
    /// The account sent more than the relay accepts. All its devices share that limit.
    #[error("Relay closed connection: too many messages")]
    Overloaded,
    #[error("Relay channel closed")]
    Closed,
    /// The daemon of this computer could not be reached or ended the talk.
    #[error("Local socket error: {0}")]
    LocalSocket(String),
}

/// What a closed connection means. Close code 4403 is final: another try gets the same answer.
fn closed_by_relay(frame: Option<CloseFrame>) -> RelayError {
    match frame {
        Some(frame) if u16::from(frame.code) == 4403 => {
            RelayError::Refused(if frame.reason.as_str() == "disabled" { "disabled" } else { "revoked" })
        }
        Some(frame) if u16::from(frame.code) == 1013 => RelayError::Overloaded,
        frame => RelayError::Transport(format!("Relay closed connection: {frame:?}")),
    }
}

/// Deterministic exponential backoff schedule for relay reconnects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackoffSchedule {
    pub initial_ms: u64,
    pub max_ms: u64,
}

impl Default for BackoffSchedule {
    fn default() -> Self {
        Self {
            initial_ms: 500,
            max_ms: 30_000,
        }
    }
}

impl BackoffSchedule {
    pub fn delay_for_attempt(&self, attempt: u32) -> Duration {
        let shift = attempt.saturating_sub(1).min(10);
        let ms = self
            .initial_ms
            .saturating_mul(1u64 << shift)
            .min(self.max_ms);
        Duration::from_millis(ms)
    }
}

/// Configuration for connecting to a live Bosun relay endpoint (`wss://` or loopback `ws://`).
#[derive(Clone)]
pub struct RelayClientConfig {
    pub relay_url: String,
    pub account_id: String,
    pub identity: DeviceIdentity,
    pub mode: RelayAuthMode,
    /// Optional dev-mode bearer token (used only for local development relays).
    pub dev_token: Option<String>,
    pub backoff: BackoffSchedule,
    pub handshake_timeout: Duration,
}

impl std::fmt::Debug for RelayClientConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayClientConfig")
            .field("relay_url", &self.relay_url)
            .field("account_id", &self.account_id)
            .field("device_id", &self.identity.device)
            .field("mode", &self.mode)
            .finish()
    }
}

impl RelayClientConfig {
    pub fn validate_url(&self) -> Result<Url, RelayError> {
        let url = Url::parse(&self.relay_url)
            .map_err(|e| RelayError::InvalidUrl(e.to_string()))?;
        match url.scheme() {
            "wss" => Ok(url),
            "ws" => {
                let is_loopback = matches!(
                    url.host(),
                    Some(url::Host::Ipv4(ip)) if ip.is_loopback()
                ) || matches!(
                    url.host_str(),
                    Some("localhost")
                );
                if is_loopback {
                    Ok(url)
                } else {
                    Err(RelayError::InvalidUrl(
                        "Plaintext ws:// is only permitted for loopback relays".into(),
                    ))
                }
            }
            other => Err(RelayError::InvalidUrl(format!(
                "Unsupported relay scheme: {other}"
            ))),
        }
    }
}

/// Typed outbound commands sent over the live Relay WebSocket.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum RelayOutbound {
    Devs {
        v: u8,
        account: String,
        after: u64,
    },
    Grants {
        v: u8,
        after: u64,
    },
    Discs {
        v: u8,
        account: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        after: Option<String>,
    },
    Sub {
        v: u8,
        thread: String,
        epoch: u64,
        after: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        meta: Option<bool>,
        #[serde(rename = "metaResume", skip_serializing_if = "Option::is_none")]
        meta_resume: Option<Value>,
    },
    MetaPageAck {
        v: u8,
        thread: String,
        id: String,
        next: MetaStreamCursor,
    },
    Unsub {
        v: u8,
        thread: String,
    },
    Cmd {
        v: u8,
        env: Value,
    },
    Ack {
        v: u8,
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        from: Option<String>,
    },
    Meta {
        v: u8,
        env: Value,
    },
    Raw(Value),
    RawText(String),
    /// Never sent: the user is looking at this thread, so its subscription goes before the others.
    Open {
        thread: String,
    },
}

impl RelayOutbound {
    pub fn to_wire_json(&self) -> Result<String, RelayError> {
        match self {
            Self::Raw(v) => serde_json::to_string(v).map_err(|e| RelayError::Protocol(e.to_string())),
            Self::RawText(s) => Ok(s.clone()),
            other => serde_json::to_string(other).map_err(|e| RelayError::Protocol(e.to_string())),
        }
    }
}

/// Parsed inbound messages from the Bosun relay wire protocol.
#[derive(Debug, Clone, PartialEq)]
pub enum RelayWireMessage {
    Challenge(RelayAuthChallenge),
    Welcome {
        device: String,
        online: Vec<String>,
        meta_resume: bool,
        /// The account has thread deletion enabled, so blob exchanges must name their thread.
        thread_delete: bool,
        /// The relay said that it stores files.
        stores_files: bool,
        /// Subscriptions the relay accepts on this connection.
        max_subscriptions: Option<usize>,
    },
    /// Reply to a `blob_put` / `blob_commit` exchange (`id` starts with `blob:`), passed through
    /// untyped: a `rejected` reply must keep its `id` so the waiting upload can be failed.
    BlobReply(Value),
    Devs {
        entries: Vec<Value>,
        head: Option<u64>,
    },
    DevsEnd {
        account: String,
        after: u64,
        count: u64,
        next: u64,
        more: bool,
        head: Option<u64>,
    },
    Grants {
        grants: Vec<Value>,
        next: Option<u64>,
    },
    GrantsEnd {
        count: u64,
        next: u64,
        more: bool,
    },
    Discovery {
        envelope: Value,
    },
    DiscsEnd {
        account: String,
        count: u64,
        next: String,
        more: bool,
    },
    Record {
        thread: String,
        epoch: u64,
        seq: u64,
        envelope: Value,
    },
    PageEnd {
        thread: String,
        epoch: u64,
        more: bool,
    },
    Frame {
        thread: String,
        envelope: Value,
    },
    Meta {
        thread: String,
        envelope: Value,
        raw: String,
    },
    MetaPageEnd {
        thread: String,
        id: String,
        after: MetaStreamCursor,
        next: MetaStreamCursor,
        head: MetaStreamCursor,
        count: u64,
    },
    MetaLive {
        thread: String,
        id: String,
        meta: MetaStreamCursor,
    },
    MetaStored {
        thread: String,
        digest: String,
        at: Option<MetaStreamCursor>,
        duplicate: bool,
    },
    MetaRejected {
        thread: String,
        id: String,
        digest: String,
        reason: String,
    },
    MetaResetRequired {
        thread: String,
        id: String,
    },
    Presence {
        device: String,
        online: bool,
    },
    JoinAnnounce {
        rv: String,
        device: String,
        role: String,
        expires_at: u64,
    },
    Command {
        envelope: Value,
    },
    CmdAck {
        id: String,
        accepted: bool,
        reason: Option<String>,
    },
    Error {
        code: String,
        message: String,
        /// The command this error answers.
        id: Option<String>,
    },
    Unknown(Value),
}

/// Events emitted by a running `RelayClient` session to higher layers (`ClientEngine`).
#[derive(Debug, Clone)]
pub enum RelayEvent {
    Connecting {
        attempt: u32,
    },
    Connected {
        device: String,
        online: Vec<String>,
        meta_resume: bool,
        thread_delete: bool,
        /// The relay said that it stores files.
        stores_files: bool,
        /// Only this computer's daemon is there. The account's relay does not answer.
        server_away: bool,
    },
    Message(RelayWireMessage),
    Disconnected {
        reason: String,
        next_retry_ms: u64,
    },
    /// The last event: the server refused this device for good, and nothing tries again.
    Refused {
        code: &'static str,
    },
}

/// Exchange ids for blob storage requests; replies carrying one bypass typed parsing.
pub const BLOB_EXCHANGE_ID_PREFIX: &str = "blob:";

/// Parses a JSON text frame from the relay into a typed `RelayWireMessage`.
pub fn parse_relay_message(text: &str) -> Result<RelayWireMessage, RelayError> {
    let val: Value =
        serde_json::from_str(text).map_err(|e| RelayError::Protocol(e.to_string()))?;
    let msg_type = val
        .get("t")
        .and_then(Value::as_str)
        .ok_or_else(|| RelayError::Protocol("Relay message missing 't' field".into()))?;

    if val
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| id.starts_with(BLOB_EXCHANGE_ID_PREFIX))
    {
        return Ok(RelayWireMessage::BlobReply(val));
    }

    match msg_type {
        "challenge" => {
            let challenge: RelayAuthChallenge = serde_json::from_value(val)
                .map_err(|e| RelayError::Protocol(format!("Invalid challenge: {e}")))?;
            Ok(RelayWireMessage::Challenge(challenge))
        }
        "welcome" => {
            let device = val
                .get("device")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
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
            let meta_resume = val
                .get("metaResume")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let thread_delete = val
                .get("threadDelete")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(RelayWireMessage::Welcome {
                device,
                online,
                meta_resume,
                thread_delete,
                // Relays before 0.1.8 say it only in this way, and nothing when they do not.
                stores_files: val
                    .get("attachments")
                    .or_else(|| val.get("metaCompact"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                max_subscriptions: val
                    .get("maxSubscriptions")
                    .and_then(Value::as_u64)
                    .and_then(|limit| usize::try_from(limit).ok()),
            })
        }
        "dev" => Ok(RelayWireMessage::Devs {
            entries: vec![val],
            head: None,
        }),
        "devs_end" => {
            let account = val
                .get("account")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let after = val.get("after").and_then(Value::as_u64).unwrap_or(0);
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            let next = val.get("next").and_then(Value::as_u64).unwrap_or(after);
            let more = val.get("more").and_then(Value::as_bool).unwrap_or(false);
            let head = val
                .get("head")
                .and_then(|h| h.get("seq").and_then(Value::as_u64).or_else(|| h.as_u64()));
            Ok(RelayWireMessage::DevsEnd {
                account,
                after,
                count,
                next,
                more,
                head,
            })
        }
        "devs" => {
            let entries = val
                .get("entries")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let head = val.get("head").and_then(Value::as_u64);
            Ok(RelayWireMessage::Devs { entries, head })
        }
        "grant" => Ok(RelayWireMessage::Grants {
            grants: vec![val],
            next: None,
        }),
        "grants_end" => {
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            let next = val.get("next").and_then(Value::as_u64).unwrap_or(0);
            let more = val.get("more").and_then(Value::as_bool).unwrap_or(false);
            Ok(RelayWireMessage::GrantsEnd { count, next, more })
        }
        "grants" => {
            let grants = val
                .get("grants")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let next = val.get("next").and_then(Value::as_u64);
            Ok(RelayWireMessage::Grants { grants, next })
        }
        "disc" => {
            let envelope = val.get("env").cloned().unwrap_or(val);
            Ok(RelayWireMessage::Discovery { envelope })
        }
        "discs_end" => {
            let account = val
                .get("account")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            let next = val
                .get("next")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let more = val.get("more").and_then(Value::as_bool).unwrap_or(false);
            Ok(RelayWireMessage::DiscsEnd {
                account,
                count,
                next,
                more,
            })
        }
        "rec" => {
            let envelope = val.get("env").cloned().unwrap_or_else(|| val.clone());
            let thread = val
                .get("thread")
                .or_else(|| envelope.get("thread"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let epoch = val
                .get("epoch")
                .or_else(|| envelope.get("epoch"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let seq = val
                .get("seq")
                .or_else(|| envelope.get("seq"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            Ok(RelayWireMessage::Record {
                thread,
                epoch,
                seq,
                envelope,
            })
        }
        "page_end" => {
            let thread = val
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let epoch = val.get("epoch").and_then(Value::as_u64).unwrap_or(0);
            let more = val.get("more").and_then(Value::as_bool).unwrap_or(false);
            Ok(RelayWireMessage::PageEnd {
                thread,
                epoch,
                more,
            })
        }
        "frm" => {
            let envelope = val.get("env").cloned().unwrap_or_else(|| val.clone());
            let thread = val
                .get("thread")
                .or_else(|| envelope.get("thread"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            Ok(RelayWireMessage::Frame { thread, envelope })
        }
        "meta" => {
            let envelope = val.get("env").cloned().unwrap_or_else(|| val.clone());
            let thread = val
                .get("thread")
                .or_else(|| envelope.get("thread"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let raw = if val.get("env").is_some() {
                serde_json::to_string(&envelope).unwrap_or_else(|_| text.to_owned())
            } else {
                text.to_owned()
            };
            Ok(RelayWireMessage::Meta {
                thread,
                envelope,
                raw,
            })
        }
        "meta_page_end" => {
            let thread = val
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let after = val
                .get("after")
                .and_then(|v| parse_meta_stream_cursor(v).ok())
                .ok_or_else(|| RelayError::Protocol("Invalid meta_page_end.after".into()))?;
            let next = val
                .get("next")
                .and_then(|v| parse_meta_stream_cursor(v).ok())
                .ok_or_else(|| RelayError::Protocol("Invalid meta_page_end.next".into()))?;
            let head = val
                .get("head")
                .and_then(|v| parse_meta_stream_cursor(v).ok())
                .ok_or_else(|| RelayError::Protocol("Invalid meta_page_end.head".into()))?;
            let count = val.get("count").and_then(Value::as_u64).unwrap_or(0);
            Ok(RelayWireMessage::MetaPageEnd {
                thread,
                id,
                after,
                next,
                head,
                count,
            })
        }
        "meta_live" => {
            let thread = val
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let meta = val
                .get("meta")
                .and_then(|v| parse_meta_stream_cursor(v).ok())
                .ok_or_else(|| RelayError::Protocol("Invalid meta_live.meta".into()))?;
            Ok(RelayWireMessage::MetaLive { thread, id, meta })
        }
        "meta_stored" => {
            let thread = val
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let digest = val
                .get("digest")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let at = val
                .get("at")
                .and_then(|v| parse_meta_stream_cursor(v).ok());
            let duplicate = val
                .get("duplicate")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(RelayWireMessage::MetaStored {
                thread,
                digest,
                at,
                duplicate,
            })
        }
        "meta_rejected" => {
            let thread = val
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let digest = val
                .get("digest")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let reason = val
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("rejected")
                .to_owned();
            Ok(RelayWireMessage::MetaRejected {
                thread,
                id,
                digest,
                reason,
            })
        }
        "meta_reset_required" => {
            let thread = val
                .get("thread")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            Ok(RelayWireMessage::MetaResetRequired { thread, id })
        }
        "presence" => {
            let device = val
                .get("device")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let online = val.get("online").and_then(Value::as_bool).unwrap_or(false);
            Ok(RelayWireMessage::Presence { device, online })
        }
        "join_announce" => {
            let rv = val
                .get("rv")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let device = val
                .get("device")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let role = val
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let expires_at = val.get("expiresAt").and_then(Value::as_u64).unwrap_or(0);
            Ok(RelayWireMessage::JoinAnnounce {
                rv,
                device,
                role,
                expires_at,
            })
        }
        "cmd" => {
            let envelope = val.get("env").cloned().unwrap_or(val);
            Ok(RelayWireMessage::Command { envelope })
        }
        "queued" | "cmd_ack" | "ack" => {
            let id = val
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let accepted = val.get("ok").and_then(Value::as_bool).unwrap_or(true);
            let reason = val
                .get("reason")
                .and_then(Value::as_str)
                .map(str::to_owned);
            Ok(RelayWireMessage::CmdAck {
                id,
                accepted,
                reason,
            })
        }
        "err" | "error" => {
            let code = val
                .get("code")
                .or_else(|| val.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("relay_error")
                .to_owned();
            let message = val
                .get("message")
                .or_else(|| val.get("detail"))
                .and_then(Value::as_str)
                .unwrap_or(&code)
                .to_owned();
            let id = val.get("id").and_then(Value::as_str).map(str::to_owned);
            Ok(RelayWireMessage::Error { code, message, id })
        }
        _ => Ok(RelayWireMessage::Unknown(val)),
    }
}

/// Builds, encrypts (sealed box to `target_box_pk`), and Ed25519-signs a Bosun `CommandEnvelope`.
pub fn build_signed_command(
    sender: &DeviceIdentity,
    target_device_id: &str,
    target_box_pk: &[u8; 32],
    command_id: &str,
    payload: &Value,
) -> Result<CommandEnvelope, RelayError> {
    build_command(sender, target_device_id, target_box_pk, command_id, payload, None, None)
        .map_err(|e| RelayError::Crypto(e.to_string()))
}

/// Builds a sealed, signed `CommandEnvelope` with the verified `DeviceList` checkpoint (`ckpt`)
/// attached to the payload body as required by Bosun's sensitive command authorization (§11.2).
pub fn build_signed_command_with_checkpoint(
    sender: &DeviceIdentity,
    target_device_id: &str,
    target_box_pk: &[u8; 32],
    command_id: &str,
    payload: &Value,
    checkpoint: &ListCheckpoint,
) -> Result<CommandEnvelope, RelayError> {
    let mut body = payload
        .as_object()
        .cloned()
        .ok_or_else(|| RelayError::Protocol("Command payload must be a JSON object".into()))?;
    let ckpt_val =
        serde_json::to_value(checkpoint).map_err(|e| RelayError::Protocol(e.to_string()))?;
    body.insert("ckpt".to_owned(), ckpt_val);
    build_signed_command(
        sender,
        target_device_id,
        target_box_pk,
        command_id,
        &Value::Object(body),
    )
}

/// Verifies signature and opens a `CommandEnvelope` addressed to `recipient`.
pub fn open_signed_command(
    envelope: &CommandEnvelope,
    sender_sign_pk: &[u8; 32],
    recipient: &DeviceIdentity,
) -> Result<Value, RelayError> {
    open_command(envelope, sender_sign_pk, recipient)
        .map_err(|e| RelayError::Crypto(e.to_string()))
}

/// Decodes a base64url 32-byte key into `[u8; 32]`.
pub fn decode_key_32(b64u_str: &str) -> Result<[u8; 32], RelayError> {
    from_b64u_fixed::<32>(b64u_str).map_err(|e| RelayError::Crypto(e.to_string()))
}

struct RelayShutdownGuard {
    shutdown: watch::Sender<bool>,
}

impl Drop for RelayShutdownGuard {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

/// Active cheaply cloneable handle to a background `RelayClient` task.
/// The underlying relay session stays alive until `close()` is called or the last handle drops.
#[derive(Clone)]
pub struct RelayHandle {
    outbound: mpsc::Sender<RelayOutbound>,
    shutdown: Arc<RelayShutdownGuard>,
}

impl RelayHandle {
    pub async fn send(&self, msg: RelayOutbound) -> Result<(), RelayError> {
        self.outbound
            .send(msg)
            .await
            .map_err(|_| RelayError::Closed)
    }

    pub async fn request_devs(&self, account: impl Into<String>, after: u64) -> Result<(), RelayError> {
        self.send(RelayOutbound::Devs {
            v: 0,
            account: account.into(),
            after,
        })
        .await
    }

    pub async fn request_grants(&self, after: u64) -> Result<(), RelayError> {
        self.send(RelayOutbound::Grants { v: 0, after }).await
    }

    pub async fn subscribe_discovery(&self, account: impl Into<String>) -> Result<(), RelayError> {
        self.subscribe_discovery_after(account, None).await
    }

    pub async fn subscribe_discovery_after(
        &self,
        account: impl Into<String>,
        after: Option<String>,
    ) -> Result<(), RelayError> {
        self.send(RelayOutbound::Discs {
            v: 0,
            account: account.into(),
            after: after.filter(|s| !s.is_empty()),
        })
        .await
    }

    pub async fn subscribe_thread(
        &self,
        thread: impl Into<String>,
        epoch: u64,
        after: u64,
    ) -> Result<(), RelayError> {
        self.subscribe_thread_with_meta(thread, epoch, after, None)
            .await
    }

    pub async fn subscribe_thread_with_meta(
        &self,
        thread: impl Into<String>,
        epoch: u64,
        after: u64,
        meta_resume: Option<(String, MetaStreamCursor)>,
    ) -> Result<(), RelayError> {
        let (meta, meta_resume_val) = match meta_resume {
            Some((id, cursor)) => (
                None,
                Some(json!({
                    "id": id,
                    "after": cursor,
                    "reject": true,
                })),
            ),
            None => (Some(true), None),
        };
        self.send(RelayOutbound::Sub {
            v: 0,
            thread: thread.into(),
            epoch,
            after,
            meta,
            meta_resume: meta_resume_val,
        })
        .await
    }

    pub async fn acknowledge_meta_page(
        &self,
        thread: impl Into<String>,
        id: impl Into<String>,
        next: MetaStreamCursor,
    ) -> Result<(), RelayError> {
        self.send(RelayOutbound::MetaPageAck {
            v: 0,
            thread: thread.into(),
            id: id.into(),
            next,
        })
        .await
    }

    pub async fn submit_meta(&self, envelope: &MetaEnvelope) -> Result<String, RelayError> {
        let raw =
            serde_json::to_string(envelope).map_err(|e| RelayError::Protocol(e.to_string()))?;
        self.send(RelayOutbound::RawText(raw.clone())).await?;
        Ok(raw)
    }

    pub async fn submit_meta_raw(&self, raw_json: String) -> Result<(), RelayError> {
        self.send(RelayOutbound::RawText(raw_json)).await
    }

    pub async fn submit_command(&self, envelope: &CommandEnvelope) -> Result<(), RelayError> {
        let env = serde_json::to_value(envelope)
            .map_err(|e| RelayError::Protocol(e.to_string()))?;
        self.submit_command_raw(env).await
    }

    /// Fetches this thread before the others that still wait for their turn.
    pub async fn open_thread(&self, thread: impl Into<String>) -> Result<(), RelayError> {
        self.send(RelayOutbound::Open { thread: thread.into() }).await
    }

    /// Sends a signed envelope that was already serialized, for example to repeat it after a reconnect.
    pub async fn submit_command_raw(&self, envelope: Value) -> Result<(), RelayError> {
        self.send(RelayOutbound::Raw(envelope)).await
    }

    pub async fn acknowledge(&self, id: impl Into<String>) -> Result<(), RelayError> {
        self.acknowledge_from(id, None).await
    }

    pub async fn acknowledge_from(
        &self,
        id: impl Into<String>,
        from: Option<String>,
    ) -> Result<(), RelayError> {
        self.send(RelayOutbound::Ack {
            v: 0,
            id: id.into(),
            from,
        })
        .await
    }

    pub fn close(&self) {
        let _ = self.shutdown.shutdown.send(true);
    }

    /// Whether both handles belong to the same connection.
    pub fn is_same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.shutdown, &other.shutdown)
    }
}

/// High-level Bosun Relay WebSocket client.
pub struct RelayClient;

impl RelayClient {
    /// Spawns a persistent reconnecting relay session and returns `(RelayHandle, Receiver<RelayEvent>)`.
    pub fn spawn(
        config: RelayClientConfig,
    ) -> Result<(RelayHandle, mpsc::Receiver<RelayEvent>), RelayError> {
        config.validate_url()?;
        let (out_tx, mut out_rx) = mpsc::channel::<RelayOutbound>(128);
        let (ev_tx, ev_rx) = mpsc::channel::<RelayEvent>(256);
        let (shut_tx, mut shut_rx) = watch::channel(false);

        tokio::spawn(async move {
            let mut attempt: u32 = 0;
            let mut overloads: u32 = 0;
            let mut pacer = SubscriptionPacer::new();
            loop {
                if *shut_rx.borrow() {
                    break;
                }
                attempt = attempt.saturating_add(1);
                let _ = ev_tx.send(RelayEvent::Connecting { attempt }).await;

                let mut established = false;
                match run_single_session(
                    &config,
                    &mut out_rx,
                    &ev_tx,
                    &mut shut_rx,
                    &mut established,
                    &mut pacer,
                )
                .await
                {
                    Ok(()) => {
                        // Clean shutdown requested.
                        break;
                    }
                    Err(RelayError::Refused(code)) => {
                        warn!(code, "the relay refused this device");
                        let _ = ev_tx.send(RelayEvent::Refused { code }).await;
                        break;
                    }
                    Err(err) => {
                        if established {
                            // A session that authenticated ends the failure streak: restart the
                            // backoff instead of penalising every later drop with the max delay.
                            attempt = 1;
                        }
                        let mut delay = config.backoff.delay_for_attempt(attempt);
                        if matches!(err, RelayError::Overloaded) {
                            // An early retry would be cut off again, and so would the account's other devices.
                            overloads = (overloads + 1).min(3);
                            let jitter = u64::from(random_bytes::<1>()[0]) * 4;
                            delay = delay.max(Duration::from_millis(1_000 * (1 << overloads) + jitter));
                            pacer.slow_down();
                        } else {
                            overloads = 0;
                        }
                        warn!(%err, attempt, retry_ms = delay.as_millis() as u64, "relay disconnected");
                        let _ = ev_tx
                            .send(RelayEvent::Disconnected {
                                reason: err.to_string(),
                                next_retry_ms: delay.as_millis() as u64,
                            })
                            .await;
                        tokio::select! {
                            _ = shut_rx.changed() => break,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                }
            }
        });

        Ok((
            RelayHandle {
                outbound: out_tx,
                shutdown: Arc::new(RelayShutdownGuard { shutdown: shut_tx }),
            },
            ev_rx,
        ))
    }

    /// Performs a single authenticated handshake and returns `(welcome_device, online_devices, RelayHandle, Receiver<RelayEvent>)`
    /// once authenticated (useful for interactive connect flows and deterministic tests).
    pub async fn connect_once(
        config: RelayClientConfig,
    ) -> Result<(String, Vec<String>, RelayHandle, mpsc::Receiver<RelayEvent>), RelayError> {
        let url = config.validate_url()?;
        let (mut ws, _) = tokio::time::timeout(config.handshake_timeout, connect_async(url.as_str()))
            .await
            .map_err(|_| RelayError::Transport("Connection timed out".into()))?
            .map_err(|e| RelayError::Transport(e.to_string()))?;

        let (device, online, meta_resume, thread_delete, stores_files, max_subscriptions) = perform_handshake(&config, &mut ws).await?;

        let (out_tx, mut out_rx) = mpsc::channel::<RelayOutbound>(128);
        let (ev_tx, ev_rx) = mpsc::channel::<RelayEvent>(256);
        let (shut_tx, mut shut_rx) = watch::channel(false);

        let _ = ev_tx
            .send(RelayEvent::Connected {
                device: device.clone(),
                online: online.clone(),
                meta_resume,
                thread_delete,
                stores_files,
                server_away: false,
            })
            .await;

        tokio::spawn(async move {
            let mut pacer = SubscriptionPacer::new();
            pacer.reset(max_subscriptions);
            let res = pump_session(ws, &config, &mut out_rx, &ev_tx, &mut shut_rx, &mut pacer).await;
            if let Err(err) = res {
                let event = match err {
                    RelayError::Refused(code) => RelayEvent::Refused { code },
                    err => RelayEvent::Disconnected { reason: err.to_string(), next_retry_ms: 0 },
                };
                let _ = ev_tx.send(event).await;
            }
        });

        Ok((
            device,
            online,
            RelayHandle {
                outbound: out_tx,
                shutdown: Arc::new(RelayShutdownGuard { shutdown: shut_tx }),
            },
            ev_rx,
        ))
    }
}

async fn run_single_session(
    config: &RelayClientConfig,
    out_rx: &mut mpsc::Receiver<RelayOutbound>,
    ev_tx: &mpsc::Sender<RelayEvent>,
    shut_rx: &mut watch::Receiver<bool>,
    established: &mut bool,
    pacer: &mut SubscriptionPacer,
) -> Result<(), RelayError> {
    let url = config.validate_url()?;
    let connect = async {
        let (mut ws, _) = tokio::time::timeout(config.handshake_timeout, connect_async(url.as_str()))
            .await
            .map_err(|_| RelayError::Transport("Connection timed out".into()))?
            .map_err(|e| RelayError::Transport(e.to_string()))?;
        let welcome = perform_handshake(config, &mut ws).await?;
        Ok::<_, RelayError>((ws, welcome))
    };
    // A server that does not answer must not keep a closed session alive.
    let (ws, (device, online, meta_resume, thread_delete, stores_files, max_subscriptions)) = tokio::select! {
        connected = connect => connected?,
        _ = shut_rx.wait_for(|closed| *closed) => return Ok(()),
    };
    *established = true;
    pacer.reset(max_subscriptions);
    let _ = ev_tx
        .send(RelayEvent::Connected {
            device,
            online,
            meta_resume,
            thread_delete,
            stores_files,
            server_away: false,
        })
        .await;

    // Higher layers (`ClientEngine`) drive ordered incremental `devs` -> `grants` + `discs` + `sub`
    // paging from verified persisted cursors on receiving `RelayEvent::Connected`.
    pump_session(ws, config, out_rx, ev_tx, shut_rx, pacer).await
}

async fn perform_handshake<S>(
    config: &RelayClientConfig,
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
) -> Result<(String, Vec<String>, bool, bool, bool, Option<usize>), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let hello = if let Some(token) = &config.dev_token {
        json!({
            "v": 0,
            "t": "hello",
            "token": token,
            "device": config.identity.device,
        })
    } else {
        json!({
            "v": 0,
            "t": "hello",
            "account": config.account_id,
            "device": config.identity.device,
            "mode": match config.mode {
                RelayAuthMode::Device => "device",
                RelayAuthMode::Recovery => "recovery",
            },
        })
    };

    ws.send(Message::Text(hello.to_string().into()))
        .await
        .map_err(|e| RelayError::Transport(e.to_string()))?;

    let first = read_next_wire_msg(ws, config.handshake_timeout).await?;
    match first {
        RelayWireMessage::Welcome {
            device,
            online,
            meta_resume,
            thread_delete,
            stores_files,
            max_subscriptions,
        } => Ok((device, online, meta_resume, thread_delete, stores_files, max_subscriptions)),
        RelayWireMessage::Challenge(challenge) => {
            let auth = relay_auth_response(&config.account_id, &config.identity, &challenge)
                .map_err(|e| RelayError::AuthFailed(e.to_string()))?;
            let auth_text =
                serde_json::to_string(&auth).map_err(|e| RelayError::Protocol(e.to_string()))?;
            ws.send(Message::Text(auth_text.into()))
                .await
                .map_err(|e| RelayError::Transport(e.to_string()))?;

            match read_next_wire_msg(ws, config.handshake_timeout).await? {
                RelayWireMessage::Welcome {
                    device,
                    online,
                    meta_resume,
                    thread_delete,
                    stores_files,
                    max_subscriptions,
                } => Ok((device, online, meta_resume, thread_delete, stores_files, max_subscriptions)),
                RelayWireMessage::Error { code, message, .. } => {
                    Err(RelayError::AuthFailed(format!("{code}: {message}")))
                }
                other => Err(RelayError::AuthFailed(format!(
                    "Expected welcome after auth, got {other:?}"
                ))),
            }
        }
        RelayWireMessage::Error { code, message, .. } => {
            Err(RelayError::AuthFailed(format!("{code}: {message}")))
        }
        other => Err(RelayError::Protocol(format!(
            "Expected challenge or welcome, got {other:?}"
        ))),
    }
}

async fn read_next_wire_msg<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    timeout: Duration,
) -> Result<RelayWireMessage, RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let frame = tokio::time::timeout(timeout, ws.next())
        .await
        .map_err(|_| RelayError::Transport("Timed out waiting for relay message".into()))?;
    match frame {
        Some(Ok(Message::Text(text))) => parse_relay_message(text.as_str()),
        Some(Ok(Message::Close(frame))) => Err(closed_by_relay(frame)),
        Some(Err(e)) => Err(RelayError::Transport(e.to_string())),
        None => Err(RelayError::Transport(
            "Relay closed connection unexpectedly".into(),
        )),
        Some(Ok(_)) => Err(RelayError::Protocol(
            "Unexpected non-text frame during handshake".into(),
        )),
    }
}

async fn pump_session<S>(
    mut ws: tokio_tungstenite::WebSocketStream<S>,
    config: &RelayClientConfig,
    out_rx: &mut mpsc::Receiver<RelayOutbound>,
    ev_tx: &mpsc::Sender<RelayEvent>,
    shut_rx: &mut watch::Receiver<bool>,
    pacer: &mut SubscriptionPacer,
) -> Result<(), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut ping_interval = tokio::time::interval(Duration::from_secs(25));
    ping_interval.tick().await;
    let (lane_tx, mut lane_rx) = mpsc::channel(256);
    // The lane at index n of the pacer is the one at n - 1 here. The last one may still be connecting.
    let mut lanes: Vec<mpsc::UnboundedSender<String>> = Vec::new();

    loop {
        if pacer.needs_lane() {
            lanes.push(lane::open(config.clone(), lane_tx.clone()));
        }
        let due = pacer.due();
        tokio::select! {
            _ = async { tokio::time::sleep_until(due.unwrap()).await }, if due.is_some() => {
                while let Some((lane, message)) = pacer.next() {
                    let text = message.to_wire_json()?;
                    match lane.checked_sub(1).and_then(|lane| lanes.get(lane)) {
                        Some(lane) => drop(lane.send(text)),
                        None => ws.send(Message::Text(text.into()))
                            .await
                            .map_err(|e| RelayError::Transport(e.to_string()))?,
                    }
                }
            }
            Some(event) = lane_rx.recv() => match event {
                LaneEvent::Opened(limit) => pacer.lane_opened(limit),
                LaneEvent::Failed(err) => {
                    warn!(%err, "no further connection for the other threads");
                    lanes.pop();
                    pacer.lane_failed();
                }
                // The threads of that lane need new requests, and those come with a new session.
                LaneEvent::Closed(err) => return Err(err),
                LaneEvent::Message(message, error) => {
                    pacer.receive(&message);
                    if let Some(error) = error {
                        if pacer.refused(&error) {
                            return Err(RelayError::Transport("No subscription left for an opened thread".into()));
                        }
                        if error["code"] == "subscription_limit" {
                            continue;
                        }
                    }
                    if ev_tx.send(RelayEvent::Message(message)).await.is_err() {
                        return Ok(());
                    }
                }
            },
            _ = shut_rx.changed() => {
                if *shut_rx.borrow() {
                    let _ = ws.close(None).await;
                    return Ok(());
                }
            }
            _ = ping_interval.tick() => {
                ws.send(Message::Ping(Vec::new().into()))
                    .await
                    .map_err(|e| RelayError::Transport(e.to_string()))?;
            }
            maybe_out = out_rx.recv() => {
                let Some(msg) = maybe_out else {
                    let _ = ws.close(None).await;
                    return Ok(());
                };
                let Some(msg) = pacer.accept(msg) else { continue };
                let text = msg.to_wire_json()?;
                let lane = lane::thread_of(&msg).map_or(0, |thread| pacer.lane_of(&thread));
                if let Some(lane) = lane.checked_sub(1).and_then(|lane| lanes.get(lane)) {
                    let _ = lane.send(text);
                    continue;
                }
                ws.send(Message::Text(text.into()))
                    .await
                    .map_err(|e| RelayError::Transport(e.to_string()))?;
            }
            maybe_in = ws.next() => {
                match maybe_in {
                    Some(Ok(Message::Text(text))) => {
                        match parse_relay_message(text.as_str()) {
                            Ok(parsed) => {
                                pacer.receive(&parsed);
                                if matches!(parsed, RelayWireMessage::Error { .. })
                                    && let Ok(error) = serde_json::from_str::<Value>(text.as_str())
                                {
                                    if pacer.refused(&error) {
                                        return Err(RelayError::Transport("No subscription left for an opened thread".into()));
                                    }
                                    // The thread keeps waiting until the user opens it. This is no error to show.
                                    if error["code"] == "subscription_limit" {
                                        continue;
                                    }
                                }
                                if ev_tx.send(RelayEvent::Message(parsed)).await.is_err() {
                                    return Ok(());
                                }
                            }
                            Err(err) => {
                                debug!(%err, "ignoring malformed relay message");
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        ws.send(Message::Pong(payload))
                            .await
                            .map_err(|e| RelayError::Transport(e.to_string()))?;
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Close(frame))) => return Err(closed_by_relay(frame)),
                    Some(Err(err)) => {
                        return Err(RelayError::Transport(err.to_string()));
                    }
                    None => {
                        return Err(RelayError::Transport("Relay stream ended".into()));
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

/// Utility helper for generating a fresh 32-byte base64url challenge nonce.
pub fn random_challenge_nonce() -> String {
    b64u(&bosun_crypto::random_bytes::<32>())
}

// ---------------------------------------------------------------------------
// Local Direct Relay Transport (`local-relay.sock`, same-UID `0600` Unix socket)
// ---------------------------------------------------------------------------

#[cfg(unix)]
const MAX_LOCAL_RELAY_LINE_BYTES: usize = 2 * 1024 * 1024;
#[cfg(unix)]
const LOCAL_DIRECT_CREDENTIAL_ID: &str = "local-direct-v0";

#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLocalDirectProfile {
    v: u8,
    account_id: String,
    daemon_device: String,
    device: StoredDevice,
}

#[cfg(unix)]
#[derive(Debug, Clone)]
pub struct LocalDirectBootstrapResult {
    pub socket_path: PathBuf,
    pub account_id: String,
    pub daemon_device: String,
    pub identity: DeviceIdentity,
    pub bootstrapped: bool,
}

#[cfg(unix)]
async fn write_ndjson_line<W>(writer: &mut W, text: &str) -> Result<(), RelayError>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    if text.len() > MAX_LOCAL_RELAY_LINE_BYTES || text.contains('\n') || text.contains('\r') {
        return Err(RelayError::Protocol("Invalid local relay NDJSON frame".into()));
    }
    let mut frame = Vec::with_capacity(text.len() + 1);
    frame.extend_from_slice(text.as_bytes());
    frame.push(b'\n');
    writer
        .write_all(&frame)
        .await
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    writer
        .flush()
        .await
        .map_err(|e| RelayError::Transport(e.to_string()))
}

#[cfg(unix)]
async fn read_ndjson_line<R>(
    reader: &mut BufReader<R>,
    timeout: Duration,
) -> Result<String, RelayError>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut partial: Vec<u8> = Vec::with_capacity(256);
    read_ndjson_line_resumable(reader, &mut partial, timeout).await
}

/// Cancel-safe NDJSON line read: bytes consumed for a still-incomplete frame are kept in
/// `partial`, and the only suspension point (`fill_buf`) consumes nothing, so dropping this
/// future (e.g. inside `tokio::select!`) and calling it again resumes the same frame intact.
#[cfg(unix)]
async fn read_ndjson_line_resumable<R>(
    reader: &mut BufReader<R>,
    partial: &mut Vec<u8>,
    timeout: Duration,
) -> Result<String, RelayError>
where
    R: tokio::io::AsyncRead + Unpin,
{
    let fut = async {
        loop {
            let chunk = reader
                .fill_buf()
                .await
                .map_err(|e| RelayError::Transport(e.to_string()))?;
            if chunk.is_empty() {
                return Err(RelayError::Transport(
                    "Local relay closed connection unexpectedly".into(),
                ));
            }
            if let Some(pos) = chunk.iter().position(|&b| b == b'\n') {
                if partial.len() + pos > MAX_LOCAL_RELAY_LINE_BYTES {
                    return Err(RelayError::Protocol(
                        "Local relay frame exceeded 2 MiB limit".into(),
                    ));
                }
                partial.extend_from_slice(&chunk[..pos]);
                reader.consume(pos + 1);
                let mut line = std::mem::take(partial);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                return String::from_utf8(line)
                    .map_err(|_| RelayError::Protocol("Local relay frame is not valid UTF-8".into()));
            }
            if partial.len() + chunk.len() > MAX_LOCAL_RELAY_LINE_BYTES {
                return Err(RelayError::Protocol(
                    "Local relay frame exceeded 2 MiB limit".into(),
                ));
            }
            partial.extend_from_slice(chunk);
            let consumed = chunk.len();
            reader.consume(consumed);
        }
    };
    tokio::time::timeout(timeout, fut)
        .await
        .map_err(|_| RelayError::Transport("Timed out waiting for local relay message".into()))?
}

/// Probes the verified same-UID `local-relay.sock`, reuses the persisted isolated local-direct
/// client identity if it matches the daemon's active local account (enabling authoritative
/// restart readback), or bootstraps a fresh local-only account + daemon enrollment if the daemon
/// is unbootstrapped. Fails closed if the local daemon is already paired to a different account.
#[cfg(unix)]
pub async fn prepare_local_direct_relay(
    explicit_socket: Option<&Path>,
    credentials: &dyn CredentialStore,
    timeout: Duration,
) -> Result<LocalDirectBootstrapResult, RelayError> {
    let (std_stream, socket_path, inode, uid) =
        editor::connect_verified_local_relay_stream(explicit_socket)
            .map_err(|e| RelayError::Transport(e.to_string()))?;
    std_stream
        .set_nonblocking(true)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let stream = tokio::net::UnixStream::from_std(std_stream)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let cred_key = CredentialKey::LocalModeDevice(LOCAL_DIRECT_CREDENTIAL_ID.to_owned());
    let stored_profile: Option<StoredLocalDirectProfile> = match credentials.get_bytes(&cred_key) {
        Ok(Some(raw)) => serde_json::from_slice::<StoredLocalDirectProfile>(&raw).ok().filter(|p| p.v == 1),
        Ok(None) => None,
        Err(err) => {
            return Err(RelayError::AuthFailed(format!(
                "Unable to read local-mode credentials: {err}"
            )));
        }
    };

    editor::verify_local_relay_inode(&socket_path, uid, inode)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let probe = json!({ "v": 0, "t": "local_status" });
    write_ndjson_line(&mut write_half, &probe.to_string()).await?;
    let status_line = read_ndjson_line(&mut reader, timeout).await?;
    let status: Value =
        serde_json::from_str(&status_line).map_err(|e| RelayError::Protocol(e.to_string()))?;
    if status.get("t").and_then(Value::as_str) != Some("local_status_result") {
        let code = status
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("unexpected_local_status");
        return Err(RelayError::Protocol(format!(
            "Local daemon rejected local_status: {code}"
        )));
    }

    let daemon_device = status
        .get("device")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| RelayError::Protocol("local_status_result missing device".into()))?
        .to_owned();
    let existing_account = status
        .get("account")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let local_mode = status
        .get("localMode")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    // Case 1: Local daemon already bootstrapped and matches our persisted local-mode identity.
    if let Some(ref existing_acc) = existing_account {
        if let Some(ref prof) = stored_profile
            && prof.account_id == *existing_acc
            && prof.daemon_device == daemon_device
        {
            let identity = import_device(&prof.device)
                .map_err(|e| RelayError::AuthFailed(format!("Invalid persisted local device: {e}")))?;
            return Ok(LocalDirectBootstrapResult {
                socket_path,
                account_id: existing_acc.clone(),
                daemon_device,
                identity,
                bootstrapped: false,
            });
        }
        if !local_mode || status["paired"] == true {
            return Err(RelayError::AuthFailed(
                "本地守护进程已配对至 Bosun 账号，请登录该账号以管理定时任务。".into(),
            ));
        }
        // The daemon is used without an account, and this app has no key for its local account: the
        // daemon made it itself when it joined an account, or the key is gone. The local account starts
        // anew, and the daemon carries its conversations over.
    }

    // Case 2: Unbootstrapped local daemon -> mint local-only account + client identity,
    // obtain daemon's signed JoinRequest, persist client credentials FIRST (fail closed!),
    // then run verified `local_bootstrap`.
    let mut entropy = random_bytes::<16>();
    let account_keys = account_from_entropy(&entropy, None)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    entropy.zeroize();
    let account_id = account_keys.account.clone();
    let client = create_device(DeviceRole::Client);

    editor::verify_local_relay_inode(&socket_path, uid, inode)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let jr_probe = json!({ "v": 0, "t": "local_status", "account": account_id });
    write_ndjson_line(&mut write_half, &jr_probe.to_string()).await?;
    let jr_line = read_ndjson_line(&mut reader, timeout).await?;
    let jr_resp: Value =
        serde_json::from_str(&jr_line).map_err(|e| RelayError::Protocol(e.to_string()))?;
    if jr_resp.get("t").and_then(Value::as_str) != Some("local_status_result") {
        let code = jr_resp
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("unexpected_local_status");
        return Err(RelayError::Protocol(format!(
            "Local daemon rejected joinRequest status query: {code}"
        )));
    }
    if existing_account.is_some() && jr_resp.get("joinRequest").is_none() {
        return Err(RelayError::AuthFailed(
            "本地守护进程已绑定至另一份本地客户端身份，已阻止越权接入。".into(),
        ));
    }
    let daemon_jr: JoinRequest = serde_json::from_value(
        jr_resp
            .get("joinRequest")
            .cloned()
            .ok_or_else(|| RelayError::Protocol("Local daemon did not provide joinRequest".into()))?,
    )
    .map_err(|e| RelayError::Protocol(format!("Invalid daemon joinRequest: {e}")))?;
    if daemon_jr.device != daemon_device || daemon_jr.role != DeviceRole::Machine {
        return Err(RelayError::AuthFailed(
            "Local daemon joinRequest identity mismatch".into(),
        ));
    }
    let daemon_box_pub = from_b64u_fixed::<32>(&daemon_jr.box_key)
        .map_err(|e| RelayError::Crypto(format!("Invalid daemon box key: {e}")))?;

    let at = Utc::now().timestamp_millis().max(1) as u64;
    let mut list = DeviceList::new(&account_id).map_err(|e| RelayError::Crypto(e.to_string()))?;
    let e1 = build_genesis_entry(&account_keys, &join_request(&client, &account_id), at)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    list.append(&e1).map_err(|e| RelayError::Crypto(e.to_string()))?;

    let mut k1_secret = random_bytes::<32>();
    let k1_commit = key_commit(&k1_secret);
    let e2 = build_key_entry(&list, &client.device, &client.sign_seed, "k1", &k1_commit, at + 1)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    list.append(&e2).map_err(|e| RelayError::Crypto(e.to_string()))?;

    let e3 = build_add_entry(
        &list,
        &client.device,
        &client.sign_seed,
        &daemon_jr,
        at + 2,
    )
    .map_err(|e| RelayError::Crypto(e.to_string()))?;
    list.append(&e3).map_err(|e| RelayError::Crypto(e.to_string()))?;

    let e4 = build_key_active_entry(&list, &client.device, &client.sign_seed, "k1", at + 3)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    list.append(&e4).map_err(|e| RelayError::Crypto(e.to_string()))?;

    let committed = committed_account_key(&account_id, "k1", k1_secret)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    k1_secret.zeroize();
    let grant_daemon = build_grant(&committed, &daemon_device, &daemon_box_pub, &client, &list)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    let grant_client = build_grant(&committed, &client.device, &client.box_public, &client, &list)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;

    // Persist local-direct client identity BEFORE mutating the daemon so restart readback is
    // guaranteed even if the app exits immediately after `local_bootstrap`.
    let new_profile = StoredLocalDirectProfile {
        v: 1,
        account_id: account_id.clone(),
        daemon_device: daemon_device.clone(),
        device: export_device(&client),
    };
    let encoded_profile = Zeroizing::new(
        serde_json::to_vec(&new_profile).map_err(|e| RelayError::Protocol(e.to_string()))?,
    );
    credentials
        .set_bytes(&cred_key, &encoded_profile)
        .map_err(|e| {
            RelayError::AuthFailed(format!(
                "Failed to persist local-mode client credentials before bootstrap: {e}"
            ))
        })?;

    editor::verify_local_relay_inode(&socket_path, uid, inode)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let mut bootstrap_msg = json!({
        "v": 0,
        "t": "local_bootstrap",
        "account": account_id,
        "entries": [e1, e2, e3, e4],
        "grants": [grant_daemon, grant_client],
    });
    if let Some(existing) = &existing_account {
        bootstrap_msg["replace"] = json!(existing);
    }
    write_ndjson_line(&mut write_half, &bootstrap_msg.to_string()).await?;
    let boot_line = read_ndjson_line(&mut reader, timeout).await?;
    let boot_resp: Value =
        serde_json::from_str(&boot_line).map_err(|e| RelayError::Protocol(e.to_string()))?;
    if boot_resp.get("t").and_then(Value::as_str) != Some("local_bootstrap_ok") {
        let code = boot_resp
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("bootstrap_failed");
        return Err(RelayError::AuthFailed(format!(
            "Local daemon rejected local_bootstrap: {code}"
        )));
    }

    Ok(LocalDirectBootstrapResult {
        socket_path,
        account_id,
        daemon_device,
        identity: client,
        bootstrapped: true,
    })
}

/// Spawns a persistent reconnecting Bosun v0 relay client over the verified same-UID `local-relay.sock`.
#[cfg(unix)]
pub fn spawn_local_unix_relay(
    socket_path: PathBuf,
    account_id: String,
    identity: DeviceIdentity,
    backoff: BackoffSchedule,
    handshake_timeout: Duration,
) -> Result<(RelayHandle, mpsc::Receiver<RelayEvent>), RelayError> {
    editor::resolve_local_relay_socket_path(Some(&socket_path))
        .map_err(|e| RelayError::InvalidUrl(e.to_string()))?;
    let (out_tx, mut out_rx) = mpsc::channel::<RelayOutbound>(128);
    let (ev_tx, ev_rx) = mpsc::channel::<RelayEvent>(256);
    let (shut_tx, mut shut_rx) = watch::channel(false);

    tokio::spawn(async move {
        let mut attempt: u32 = 0;
        loop {
            if *shut_rx.borrow() {
                break;
            }
            attempt = attempt.saturating_add(1);
            let _ = ev_tx.send(RelayEvent::Connecting { attempt }).await;

            let mut established = false;
            let started = std::time::Instant::now();
            match run_single_local_unix_session(
                &socket_path,
                &account_id,
                &identity,
                handshake_timeout,
                &mut out_rx,
                &ev_tx,
                &mut shut_rx,
                &mut established,
            )
            .await
            {
                Ok(()) => break,
                Err(err) => {
                    // A daemon that takes the app and drops it at once is not asked twice a second.
                    if established && started.elapsed() >= STABLE_AFTER {
                        attempt = 1;
                    }
                    let delay = backoff.delay_for_attempt(attempt);
                    warn!(%err, attempt, retry_ms = delay.as_millis() as u64, "local relay disconnected");
                    let _ = ev_tx
                        .send(RelayEvent::Disconnected {
                            reason: err.to_string(),
                            next_retry_ms: delay.as_millis() as u64,
                        })
                        .await;
                    tokio::select! {
                        _ = shut_rx.changed() => break,
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    });

    Ok((
        RelayHandle {
            outbound: out_tx,
            shutdown: Arc::new(RelayShutdownGuard { shutdown: shut_tx }),
        },
        ev_rx,
    ))
}

#[cfg(unix)]
async fn run_single_local_unix_session(
    socket_path: &Path,
    account_id: &str,
    identity: &DeviceIdentity,
    handshake_timeout: Duration,
    out_rx: &mut mpsc::Receiver<RelayOutbound>,
    ev_tx: &mpsc::Sender<RelayEvent>,
    shut_rx: &mut watch::Receiver<bool>,
    established: &mut bool,
) -> Result<(), RelayError> {
    let session = open_local_session(socket_path, account_id, identity, handshake_timeout, false).await?;
    *established = true;
    let _ = ev_tx
        .send(RelayEvent::Connected {
            device: session.device.clone(),
            online: session.online.clone(),
            meta_resume: session.meta_resume,
            // The local daemon socket has no blob storage behind it.
            thread_delete: false,
            stores_files: false,
            server_away: false,
        })
        .await;
    session.pump(out_rx, ev_tx, shut_rx).await
}

#[cfg(unix)]
pub(crate) struct LocalSession {
    reader: BufReader<tokio::net::unix::OwnedReadHalf>,
    write_half: tokio::net::unix::OwnedWriteHalf,
    path: PathBuf,
    inode: (u64, u64),
    uid: u32,
    device: String,
    online: Vec<String>,
    meta_resume: bool,
    /// The machine that answers. Only known for the account of the user.
    pub(crate) machine: String,
}

/// Signs in on the daemon's socket. With `user_account` the daemon has to be in that account and to
/// offer its threads here.
#[cfg(unix)]
pub(crate) async fn open_local_session(
    socket_path: &Path,
    account_id: &str,
    identity: &DeviceIdentity,
    handshake_timeout: Duration,
    user_account: bool,
) -> Result<LocalSession, RelayError> {
    let (std_stream, verified_path, inode, uid) =
        editor::connect_verified_local_relay_stream(Some(socket_path))
            .map_err(|e| RelayError::Transport(e.to_string()))?;
    std_stream
        .set_nonblocking(true)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let stream = tokio::net::UnixStream::from_std(std_stream)
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    let mut machine = String::new();
    if user_account {
        write_ndjson_line(&mut write_half, r#"{"v":0,"t":"local_status"}"#).await?;
        let line = read_ndjson_line(&mut reader, handshake_timeout).await?;
        let status: Value = serde_json::from_str(&line).map_err(|e| RelayError::Protocol(e.to_string()))?;
        if status["pairedAccount"] != account_id || status["accountPath"] != true {
            return Err(RelayError::Transport("the daemon does not serve this account".into()));
        }
        machine = status["device"].as_str().unwrap_or_default().to_owned();
    }

    // 1. Bosun v0 relay challenge/auth handshake over local-relay.sock.
    let hello = json!({
        "v": 0,
        "t": "hello",
        "account": account_id,
        "device": identity.device,
        "mode": "device",
    });
    write_ndjson_line(&mut write_half, &hello.to_string()).await?;

    let first_line = read_ndjson_line(&mut reader, handshake_timeout).await?;
    let (device, online, meta_resume) = match parse_relay_message(&first_line)? {
        RelayWireMessage::Welcome {
            device,
            online,
            meta_resume,
            ..
        } => (device, online, meta_resume),
        RelayWireMessage::Challenge(challenge) => {
            let auth = relay_auth_response(account_id, identity, &challenge)
                .map_err(|e| RelayError::AuthFailed(e.to_string()))?;
            let auth_text =
                serde_json::to_string(&auth).map_err(|e| RelayError::Protocol(e.to_string()))?;
            write_ndjson_line(&mut write_half, &auth_text).await?;
            let reply_line = read_ndjson_line(&mut reader, handshake_timeout).await?;
            match parse_relay_message(&reply_line)? {
                RelayWireMessage::Welcome {
                    device,
                    online,
                    meta_resume,
                    ..
                } => (device, online, meta_resume),
                RelayWireMessage::Error { code, message, .. } => {
                    return Err(RelayError::AuthFailed(format!("{code}: {message}")));
                }
                other => {
                    return Err(RelayError::AuthFailed(format!(
                        "Expected welcome from local relay, got {other:?}"
                    )));
                }
            }
        }
        RelayWireMessage::Error { code, message, .. } => {
            return Err(RelayError::AuthFailed(format!("{code}: {message}")));
        }
        other => {
            return Err(RelayError::Protocol(format!(
                "Expected challenge or welcome from local relay, got {other:?}"
            )));
        }
    };

    Ok(LocalSession { reader, write_half, path: verified_path, inode, uid, device, online, meta_resume, machine })
}

#[cfg(unix)]
impl LocalSession {
    pub(crate) async fn pump(
        self,
        out_rx: &mut mpsc::Receiver<RelayOutbound>,
        ev_tx: &mpsc::Sender<RelayEvent>,
        shut_rx: &mut watch::Receiver<bool>,
    ) -> Result<(), RelayError> {
        let Self { mut reader, mut write_half, path: verified_path, inode, uid, .. } = self;
        // 2. Bidirectional NDJSON pump with continuous socket-inode verification before writes.
        // `partial_line` outlives each `select!` round so a read cancelled by another branch never
        // loses the bytes it already consumed from a frame spanning several socket reads.
        let mut partial_line: Vec<u8> = Vec::new();
        loop {
            tokio::select! {
                _ = shut_rx.changed() => {
                    if *shut_rx.borrow() {
                        let _ = write_half.shutdown().await;
                        return Ok(());
                    }
                }
                maybe_out = out_rx.recv() => {
                    let Some(msg) = maybe_out else {
                        let _ = write_half.shutdown().await;
                        return Ok(());
                    };
                    if matches!(msg, RelayOutbound::Open { .. }) {
                        continue;
                    }
                    editor::verify_local_relay_inode(&verified_path, uid, inode)
                        .map_err(|e| RelayError::Transport(e.to_string()))?;
                    let text = msg.to_wire_json()?;
                    write_ndjson_line(&mut write_half, &text).await?;
                }
                maybe_line = read_ndjson_line_resumable(
                    &mut reader,
                    &mut partial_line,
                    Duration::from_secs(3600),
                ) => {
                    let line = maybe_line?;
                    if line.trim().is_empty() {
                        continue;
                    }
                    match parse_relay_message(&line) {
                        Ok(parsed) => {
                            if ev_tx.send(RelayEvent::Message(parsed)).await.is_err() {
                                return Ok(());
                            }
                        }
                        Err(err) => {
                            debug!(%err, "ignoring malformed local relay message");
                        }
                    }
                }
            }
        }
    }
}

fn validate_ws_url(raw: &str) -> Result<Url, RelayError> {
    let url = Url::parse(raw).map_err(|e| RelayError::InvalidUrl(e.to_string()))?;
    match url.scheme() {
        "wss" => Ok(url),
        "ws" => {
            let is_loopback = matches!(
                url.host(),
                Some(url::Host::Ipv4(ip)) if ip.is_loopback()
            ) || matches!(url.host_str(), Some("localhost" | "::1" | "[::1]"));
            if is_loopback {
                Ok(url)
            } else {
                Err(RelayError::InvalidUrl(
                    "Plaintext ws:// is only permitted for loopback relays".into(),
                ))
            }
        }
        other => Err(RelayError::InvalidUrl(format!(
            "Unsupported relay scheme: {other}"
        ))),
    }
}

pub(crate) async fn connect_raw_auth_ws(
    ws_url: &str,
    account_id: &str,
    member_id: &str,
    sign_seed: &[u8; 32],
    mode: RelayAuthMode,
    timeout: Duration,
) -> Result<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>, RelayError> {
    let url = validate_ws_url(ws_url)?;
    let (mut ws, _) = tokio::time::timeout(timeout, connect_async(url.as_str()))
        .await
        .map_err(|_| RelayError::Transport("Connection timed out".into()))?
        .map_err(|e| RelayError::Transport(e.to_string()))?;

    let hello = json!({
        "v": 0,
        "t": "hello",
        "account": account_id,
        "device": member_id,
        "mode": mode.as_str(),
    });
    ws.send(Message::Text(hello.to_string().into()))
        .await
        .map_err(|e| RelayError::Transport(e.to_string()))?;

    match read_next_wire_msg(&mut ws, timeout).await? {
        RelayWireMessage::Welcome { device, .. } if device == member_id => Ok(ws),
        RelayWireMessage::Challenge(challenge) => {
            let _ = from_b64u_fixed::<32>(&challenge.nonce)
                .map_err(|e| RelayError::AuthFailed(e.to_string()))?;
            let digest = relay_auth_digest(account_id, member_id, &challenge, mode)
                .map_err(|e| RelayError::AuthFailed(e.to_string()))?;
            let sig = ed25519_sign(sign_seed, &digest);
            let auth = json!({ "v": 0, "t": "auth", "sig": b64u(&sig) });
            ws.send(Message::Text(auth.to_string().into()))
                .await
                .map_err(|e| RelayError::Transport(e.to_string()))?;
            match read_next_wire_msg(&mut ws, timeout).await? {
                RelayWireMessage::Welcome { device, .. } if device == member_id => Ok(ws),
                RelayWireMessage::Error { code, message, .. } => {
                    Err(RelayError::AuthFailed(format!("{code}: {message}")))
                }
                other => Err(RelayError::AuthFailed(format!(
                    "Expected welcome after auth, got {other:?}"
                ))),
            }
        }
        RelayWireMessage::Error { code, message, .. } => {
            Err(RelayError::AuthFailed(format!("{code}: {message}")))
        }
        other => Err(RelayError::Protocol(format!(
            "Unexpected handshake response: {other:?}"
        ))),
    }
}

async fn read_raw_json_msg<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    timeout: Duration,
) -> Result<Value, RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let frame = tokio::time::timeout(timeout, ws.next())
        .await
        .map_err(|_| RelayError::Transport("Timed out waiting for relay reply".into()))?;
    match frame {
        Some(Ok(Message::Text(text))) => {
            let val: Value = serde_json::from_str(text.as_str())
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
            Ok(val)
        }
        Some(Ok(Message::Close(cf))) => Err(RelayError::Transport(format!(
            "Relay closed socket: {cf:?}"
        ))),
        Some(Err(e)) => Err(RelayError::Transport(e.to_string())),
        None => Err(RelayError::Transport(
            "Relay closed connection unexpectedly".into(),
        )),
        Some(Ok(_)) => Err(RelayError::Protocol("Unexpected non-text frame".into())),
    }
}

pub(crate) async fn fetch_all_devs_ws<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    account_id: &str,
    timeout: Duration,
) -> Result<Vec<Value>, RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut after = 0u64;
    let mut entries = Vec::new();
    for _ in 0..1000 {
        let req = json!({ "v": 0, "t": "devs", "account": account_id, "after": after });
        ws.send(Message::Text(req.to_string().into()))
            .await
            .map_err(|e| RelayError::Transport(e.to_string()))?;
        loop {
            let msg = read_raw_json_msg(ws, timeout).await?;
            match msg.get("t").and_then(Value::as_str) {
                Some("dev") => entries.push(msg),
                Some("devs_end") => {
                    let more = msg.get("more").and_then(Value::as_bool).unwrap_or(false);
                    let next = msg.get("next").and_then(Value::as_u64).unwrap_or(after);
                    if !more {
                        return Ok(entries);
                    }
                    after = next;
                    break;
                }
                _ => {}
            }
        }
    }
    Err(RelayError::Protocol("Device list pagination exceeded limit".into()))
}

pub(crate) async fn fetch_all_grants_ws<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    account_id: &str,
    to_id: &str,
    timeout: Duration,
) -> Result<Vec<Value>, RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut after = 0u64;
    let mut grants = Vec::new();
    for _ in 0..1000 {
        let req = json!({ "v": 0, "t": "grants", "to": to_id, "after": after });
        ws.send(Message::Text(req.to_string().into()))
            .await
            .map_err(|e| RelayError::Transport(e.to_string()))?;
        loop {
            let msg = read_raw_json_msg(ws, timeout).await?;
            match msg.get("t").and_then(Value::as_str) {
                Some("grant") => {
                    if msg.get("account").and_then(Value::as_str) == Some(account_id)
                        && msg.get("to").and_then(Value::as_str) == Some(to_id)
                    {
                        grants.push(msg);
                    }
                }
                Some("grants_end") => {
                    let more = msg.get("more").and_then(Value::as_bool).unwrap_or(false);
                    let next = msg.get("next").and_then(Value::as_u64).unwrap_or(after);
                    if !more {
                        return Ok(grants);
                    }
                    after = next;
                    break;
                }
                _ => {}
            }
        }
    }
    Err(RelayError::Protocol("Grant pagination exceeded limit".into()))
}

pub(crate) async fn append_dev_entry_ws<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    account_id: &str,
    entry: &Value,
    timeout: Duration,
) -> Result<(), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let expected_seq = entry.get("seq").and_then(Value::as_u64);
    ws.send(Message::Text(entry.to_string().into()))
        .await
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    loop {
        let msg = read_raw_json_msg(ws, timeout).await?;
        if msg.get("t").and_then(Value::as_str) == Some("dev_appended")
            && msg.get("account").and_then(Value::as_str) == Some(account_id)
            && msg.get("seq").and_then(Value::as_u64) == expected_seq
        {
            return Ok(());
        }
    }
}

pub(crate) async fn send_grant_ws<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    grant: &Value,
    timeout: Duration,
) -> Result<(), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let scope = grant.get("scope").and_then(Value::as_str).unwrap_or_default();
    let key = grant.get("key").and_then(Value::as_str).unwrap_or_default();
    let to = grant.get("to").and_then(Value::as_str).unwrap_or_default();
    ws.send(Message::Text(grant.to_string().into()))
        .await
        .map_err(|e| RelayError::Transport(e.to_string()))?;
    loop {
        let msg = read_raw_json_msg(ws, timeout).await?;
        if msg.get("t").and_then(Value::as_str) == Some("granted")
            && msg.get("scope").and_then(Value::as_str) == Some(scope)
            && msg.get("key").and_then(Value::as_str) == Some(key)
            && msg.get("to").and_then(Value::as_str) == Some(to)
        {
            return Ok(());
        }
    }
}

/// Sends grants to one device without waiting for each answer.
pub(crate) async fn send_grants_ws<S>(
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
    grants: &[Value],
    timeout: Duration,
) -> Result<(), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    for grant in grants {
        ws.send(Message::Text(grant.to_string().into()))
            .await
            .map_err(|e| RelayError::Transport(e.to_string()))?;
    }
    let mut left = grants.len();
    while left > 0 {
        let msg = read_raw_json_msg(ws, timeout).await?;
        if msg["t"] == "granted" && grants.iter().any(|grant| {
            ["scope", "key", "to"].iter().all(|field| grant[*field] == msg[*field])
        }) {
            left -= 1;
        }
    }
    Ok(())
}

/// Verifies an already-enrolled device identity can complete challenge-response authentication
/// against the target relay (`mode: "device"`).
pub async fn verify_device_on_relay_ws(
    ws_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
) -> Result<(), RelayError> {
    let mut ws = connect_raw_auth_ws(
        ws_url,
        account_id,
        &device.device,
        &device.sign_seed,
        RelayAuthMode::Device,
        Duration::from_secs(15),
    )
    .await?;
    let _ = ws.close(None).await;
    Ok(())
}

/// Completes (or resumes) first-device account key provisioning (`k1` commitment, recipient +
/// recovery escrow grants, `key_active`, and recipient grant readback verification) over an
/// authenticated device WebSocket using pre-staged signed entries.
#[allow(clippy::too_many_arguments)]
pub async fn provision_staged_first_device_ws(
    ws_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
    genesis: &Value,
    commit_entry: &Value,
    local_grant: &Value,
    escrow_grant: &Value,
    now_ms: u64,
) -> Result<Vec<Value>, RelayError> {
    let timeout = Duration::from_secs(15);
    let genesis_hash = entry_hash(genesis).map_err(|e| RelayError::Crypto(e.to_string()))?;
    let genesis_ckpt = ListCheckpoint {
        account: account_id.to_owned(),
        seq: 1,
        hash: b64u(&genesis_hash),
    };
    let expected_commit = commit_entry
        .get("commit")
        .and_then(Value::as_str)
        .ok_or_else(|| RelayError::Crypto("Staged k1 entry missing commit".into()))?;
    let staged_list =
        DeviceList::verify(account_id, &[genesis.clone(), commit_entry.clone()], None)
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
    // Verify staged local grant decrypts cleanly before touching remote relay state.
    let _ = open_grant(local_grant, &staged_list, device)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;

    let mut ws = connect_raw_auth_ws(
        ws_url,
        account_id,
        &device.device,
        &device.sign_seed,
        RelayAuthMode::Device,
        timeout,
    )
    .await?;

    let result = async {
        let entries = fetch_all_devs_ws(&mut ws, account_id, timeout).await?;
        let mut list = DeviceList::verify(account_id, &entries, Some(&genesis_ckpt))
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        list.require_active(&device.device, Some(DeviceRole::Client))
            .map_err(|e| RelayError::Crypto(e.to_string()))?;

        let existing_k1_commit = list.account_key_commit("k1").map(str::to_owned);
        if let Some(ref existing) = existing_k1_commit {
            if existing != expected_commit {
                return Err(RelayError::Crypto(
                    "Conflicting k1 commitment on remote device list".into(),
                ));
            }
        } else {
            let entry_to_append = if list.entries().len() == 1 {
                commit_entry.clone()
            } else {
                build_key_entry(
                    &list,
                    &device.device,
                    &device.sign_seed,
                    "k1",
                    expected_commit,
                    now_ms,
                )
                .map_err(|e| RelayError::Crypto(e.to_string()))?
            };
            append_dev_entry_ws(&mut ws, account_id, &entry_to_append, timeout).await?;
            list.append(&entry_to_append)
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
        }

        if list.active_account_key().is_none() {
            send_grant_ws(&mut ws, local_grant, timeout).await?;
            send_grant_ws(&mut ws, escrow_grant, timeout).await?;

            let peers: Vec<(String, [u8; 32])> = list
                .active_devices(None)
                .into_iter()
                .filter(|d| d.device != device.device)
                .map(|d| (d.device.clone(), d.box_pub))
                .collect();
            if !peers.is_empty() {
                let opened = open_grant(local_grant, &staged_list, device)
                    .map_err(|e| RelayError::Crypto(e.to_string()))?;
                let committed = CommittedKey {
                    account: opened.account.clone(),
                    scope: opened.scope.clone(),
                    key: opened.key.clone(),
                    secret: opened.secret,
                    from_epoch: opened.from_epoch,
                    commit: opened.commit.clone(),
                    authority: opened.authority.clone(),
                };
                for (peer_id, peer_box) in peers {
                    let g = build_grant(&committed, &peer_id, &peer_box, device, &list)
                        .map_err(|e| RelayError::Crypto(e.to_string()))?;
                    send_grant_ws(&mut ws, &g, timeout).await?;
                }
            }

            let active_entry = build_key_active_entry(
                &list,
                &device.device,
                &device.sign_seed,
                "k1",
                now_ms,
            )
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
            append_dev_entry_ws(&mut ws, account_id, &active_entry, timeout).await?;
            list.append(&active_entry)
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
        }

        if list.active_account_key() != Some("k1") || list.account_key_publication_suspended() {
            return Err(RelayError::Protocol("Account key k1 did not activate".into()));
        }

        // Verify recipient grant is durably readable back from the relay before clearing stage.
        let verify_grants =
            fetch_all_grants_ws(&mut ws, account_id, &device.device, timeout).await?;
        let mut verified_k1 = false;
        for raw_g in &verify_grants {
            if let Ok(opened) = open_grant(raw_g, &list, device)
                && opened.scope == account_id
                && opened.key == "k1"
            {
                verified_k1 = true;
                break;
            }
        }
        if !verified_k1 {
            return Err(RelayError::Crypto(
                "missing_key: first device could not read back published k1 grant".into(),
            ));
        }

        Ok(list.entries().to_vec())
    }
    .await;

    let _ = ws.close(None).await;
    result
}

/// Completes first-device account key provisioning (`k1` commitment, recipient + recovery escrow
/// grants, and `key_active`) over an authenticated device WebSocket after `POST /v0/accounts`.
pub async fn provision_first_device_ws(
    ws_url: &str,
    account_id: &str,
    device: &DeviceIdentity,
    genesis: &Value,
    now_ms: u64,
) -> Result<Vec<Value>, RelayError> {
    let mut secret = random_bytes::<32>();
    let committed = committed_account_key(account_id, "k1", secret)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    secret.zeroize();
    let mut staged_list = DeviceList::verify(account_id, std::slice::from_ref(genesis), None)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    let commit_entry = build_key_entry(
        &staged_list,
        &device.device,
        &device.sign_seed,
        "k1",
        &committed.commit,
        now_ms,
    )
    .map_err(|e| RelayError::Crypto(e.to_string()))?;
    staged_list
        .append(&commit_entry)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    let local_grant = build_grant(
        &committed,
        &device.device,
        &device.box_public,
        device,
        &staged_list,
    )
    .map_err(|e| RelayError::Crypto(e.to_string()))?;
    let rbox = staged_list
        .account_rbox()
        .ok_or_else(|| RelayError::Crypto("Missing account rbox in genesis".into()))?;
    let escrow_grant = build_grant(&committed, account_id, &rbox, device, &staged_list)
        .map_err(|e| RelayError::Crypto(e.to_string()))?;
    provision_staged_first_device_ws(
        ws_url,
        account_id,
        device,
        genesis,
        &commit_entry,
        &local_grant,
        &escrow_grant,
        now_ms,
    )
    .await
}

fn next_account_key_id(current: Option<&str>) -> String {
    let current_num = current
        .and_then(|s| s.strip_prefix('k'))
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(0);
    format!("k{}", current_num + 1)
}

/// Another device that made the next account key and never granted it has this long, then the key is made again.
const ROTATION_ABANDONED_AFTER_MS: u64 = 10 * 60_000;

fn crypto(e: impl std::fmt::Display) -> RelayError {
    RelayError::Crypto(e.to_string())
}

/// Revokes devices that are still active, each with the cutoff of the threads it wrote, then makes the account key
/// that they never get. Without a device to revoke it finishes a rotation that was cut short. `current` ends up as
/// the list that the relay holds, also after an error. Publication stays suspended while another device rotates.
async fn revoke_and_rotate<S>(
    dev_ws: &mut tokio_tungstenite::WebSocketStream<S>,
    device: &DeviceIdentity,
    current: &mut DeviceList,
    revoke: &[(String, Vec<CutoffItem>)],
    now_ms: u64,
    timeout: Duration,
) -> Result<(), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let account_id = current.account().to_owned();
    // The next account key, made here and not yet active.
    let mut candidate: Option<CommittedKey> = None;
    for attempt in 0..6 {
        let step: Result<(), RelayError> = async {
            if attempt > 0 {
                let trusted = current.checkpoint().map_err(crypto)?;
                let entries = fetch_all_devs_ws(dev_ws, &account_id, timeout).await?;
                *current = DeviceList::verify(&account_id, &entries, Some(&trusted)).map_err(crypto)?;
            }
            current
                .require_active(&device.device, Some(DeviceRole::Client))
                .map_err(crypto)?;

            for (target, cutoff) in revoke {
                if !current.is_active(target) {
                    continue;
                }
                let entry = build_revoke_entry(
                    current,
                    &device.device,
                    &device.sign_seed,
                    target,
                    now_ms,
                    cutoff.clone(),
                )
                .map_err(crypto)?;
                append_dev_entry_ws(dev_ws, &account_id, &entry, timeout).await?;
                current.append(&entry).map_err(crypto)?;
            }
            if !current.account_key_publication_suspended() {
                return Ok(());
            }

            let pending = current
                .pending_account_key()
                .map(|(key, at)| (key.to_owned(), at));
            if let Some((key, made_at)) = &pending
                && candidate
                    .as_ref()
                    .is_none_or(|made| current.account_key_commit(key) != Some(&made.commit))
            {
                candidate = fetch_all_grants_ws(dev_ws, &account_id, &device.device, timeout)
                    .await?
                    .iter()
                    .filter_map(|raw| open_grant(raw, current, device).ok())
                    .find(|opened| opened.scope == account_id && opened.key == *key)
                    .map(|opened| committed_account_key(&account_id, key, opened.secret))
                    .transpose()
                    .map_err(crypto)?;
                if candidate.is_none() && now_ms < made_at.saturating_add(ROTATION_ABANDONED_AFTER_MS) {
                    return Ok(());
                }
            }
            if pending.is_none() {
                candidate = None;
            }
            if candidate.is_none() {
                let next_key = next_account_key_id(current.current_account_key());
                let mut secret = random_bytes::<32>();
                let made = committed_account_key(&account_id, &next_key, secret).map_err(crypto)?;
                secret.zeroize();
                let entry = build_key_entry(
                    current,
                    &device.device,
                    &device.sign_seed,
                    &next_key,
                    &made.commit,
                    now_ms,
                )
                .map_err(crypto)?;
                candidate = Some(made);
                append_dev_entry_ws(dev_ws, &account_id, &entry, timeout).await?;
                current.append(&entry).map_err(crypto)?;
            }
            let Some(committed) = candidate.as_ref() else {
                return Err(RelayError::Crypto("missing_key: no account key to activate".into()));
            };

            let rbox = current
                .account_rbox()
                .ok_or_else(|| RelayError::Crypto("Missing account rbox".into()))?;
            let escrow = build_grant(committed, &account_id, &rbox, device, current).map_err(crypto)?;
            send_grant_ws(dev_ws, &escrow, timeout).await?;
            for peer in current.active_devices(None) {
                let grant = build_grant(committed, &peer.device, &peer.box_pub, device, current)
                    .map_err(crypto)?;
                send_grant_ws(dev_ws, &grant, timeout).await?;
            }
            // A key that this device cannot read back would lock it out once it is active.
            let readable = fetch_all_grants_ws(dev_ws, &account_id, &device.device, timeout)
                .await?
                .iter()
                .filter_map(|raw| open_grant(raw, current, device).ok())
                .any(|opened| opened.scope == account_id && opened.key == committed.key);
            if !readable {
                return Err(RelayError::Crypto(
                    "missing_key: could not read back rotated account key grant".into(),
                ));
            }

            let active = build_key_active_entry(
                current,
                &device.device,
                &device.sign_seed,
                &committed.key,
                now_ms,
            )
            .map_err(crypto)?;
            append_dev_entry_ws(dev_ws, &account_id, &active, timeout).await?;
            current.append(&active).map_err(crypto)
        }
        .await;

        match step {
            Err(RelayError::Protocol(code))
                if matches!(
                    code.as_str(),
                    "seq_conflict" | "prev_mismatch" | "superseded" | "list_behind" | "revoked_device"
                ) && attempt < 5 =>
            {
                continue;
            }
            done => return done,
        }
    }
    Ok(())
}

/// Removes a device from the account, or finishes the key rotation of an earlier removal when `revoke` is empty.
pub(crate) async fn revoke_devices_ws(
    ws_url: &str,
    device: &DeviceIdentity,
    current: &mut DeviceList,
    revoke: &[(String, Vec<CutoffItem>)],
    now_ms: u64,
) -> Result<(), RelayError> {
    let timeout = Duration::from_secs(15);
    let account_id = current.account().to_owned();
    let mut ws = connect_raw_auth_ws(
        ws_url,
        &account_id,
        &device.device,
        &device.sign_seed,
        RelayAuthMode::Device,
        timeout,
    )
    .await?;
    let done = async {
        let trusted = current.checkpoint().map_err(crypto)?;
        let entries = fetch_all_devs_ws(&mut ws, &account_id, timeout).await?;
        *current = DeviceList::verify(&account_id, &entries, Some(&trusted)).map_err(crypto)?;
        revoke_and_rotate(&mut ws, device, current, revoke, now_ms, timeout).await
    }
    .await;
    let _ = ws.close(None).await;
    done
}

/// Joins a new client device to an existing account using a verified recovery code
/// (automatic OS Keychain recovery sync or manual legacy recovery). Mirrors `recoverJoinedDevice`.
///
/// After the replacement device is verified active with readable grants, cleanly revokes any
/// tracked `retire_self_devices` belonging strictly to this local installation and completes
/// standard account key rotation so no ghost active client devices accumulate.
pub async fn recover_joined_device_ws(
    ws_url: &str,
    account_id: &str,
    recovery_code: &str,
    device: &DeviceIdentity,
    retire_self_devices: &[String],
    now_ms: u64,
) -> Result<Vec<Value>, RelayError> {
    let timeout = Duration::from_secs(15);
    let (mut entropy, pinned_account) = parse_recovery_code(recovery_code)
        .map_err(|e| RelayError::Crypto(format!("invalid_recovery: {e}")))?;
    let keys: AccountKeys = account_from_entropy(&entropy, pinned_account.as_deref())
        .map_err(|e| RelayError::Crypto(format!("invalid_recovery: {e}")))?;
    entropy.zeroize();
    if keys.account != account_id {
        return Err(RelayError::Crypto(
            "wrong_account: recovery code belongs to another account".into(),
        ));
    }

    let mut trusted: Option<ListCheckpoint> = None;
    for _attempt in 0..4 {
        let mut rec_ws = connect_raw_auth_ws(
            ws_url,
            account_id,
            &keys.account,
            &keys.root_seed,
            RelayAuthMode::Recovery,
            timeout,
        )
        .await?;

        let rec_step: Result<Option<(DeviceList, Vec<CommittedKey>)>, RelayError> = async {
            let entries = fetch_all_devs_ws(&mut rec_ws, account_id, timeout).await?;
            let mut list = DeviceList::verify(account_id, &entries, trusted.as_ref())
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
            verify_recovery_keys(&list, &keys)
                .map_err(|e| RelayError::Crypto(e.to_string()))?;

            let raw_grants = fetch_all_grants_ws(&mut rec_ws, account_id, &keys.account, timeout).await?;
            let mut escrow_map: std::collections::BTreeMap<String, CommittedKey> =
                std::collections::BTreeMap::new();
            for raw_g in &raw_grants {
                if let Ok(opened) = open_escrow_grant(raw_g, &list, &keys) {
                    let map_key = format!("{}:{}", opened.scope, opened.key);
                    escrow_map.entry(map_key).or_insert(CommittedKey {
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
            let escrow: Vec<CommittedKey> = escrow_map.into_values().collect();
            let needs_initial_key = list.active_account_key().is_none();
            if !needs_initial_key
                && let Some(active) = list.active_account_key()
                && !escrow
                    .iter()
                    .any(|m| m.scope == list.account() && m.key == active)
            {
                return Err(RelayError::Crypto(
                    "missing_key: active account key not found in recovery escrow".into(),
                ));
            }

            if list.get(&device.device).is_none() {
                let req = join_request(device, account_id);
                let add = build_add_entry(&list, &keys.account, &keys.root_seed, &req, now_ms)
                    .map_err(|e| RelayError::Crypto(e.to_string()))?;
                match append_dev_entry_ws(&mut rec_ws, account_id, &add, timeout).await {
                    Ok(()) => {
                        list.append(&add)
                            .map_err(|e| RelayError::Crypto(e.to_string()))?;
                    }
                    Err(RelayError::Protocol(code)) if code == "seq_conflict" => {
                        trusted = list.checkpoint().ok();
                        return Ok(None);
                    }
                    Err(err) => return Err(err),
                }
            }
            list.require_active(&device.device, Some(DeviceRole::Client))
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
            Ok(Some((list, escrow)))
        }
        .await;
        let _ = rec_ws.close(None).await;

        let Some((list, escrow)) = rec_step? else {
            continue;
        };

        let ckpt = list
            .checkpoint()
            .map_err(|e| RelayError::Crypto(e.to_string()))?;
        let mut dev_ws = connect_raw_auth_ws(
            ws_url,
            account_id,
            &device.device,
            &device.sign_seed,
            RelayAuthMode::Device,
            timeout,
        )
        .await?;

        let enrolled = async {
            let entries = fetch_all_devs_ws(&mut dev_ws, account_id, timeout).await?;
            let mut current = DeviceList::verify(account_id, &entries, Some(&ckpt))
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
            current
                .require_active(&device.device, Some(DeviceRole::Client))
                .map_err(|e| RelayError::Crypto(e.to_string()))?;

            if current.active_account_key().is_none() {
                let mut secret = random_bytes::<32>();
                let committed = committed_account_key(account_id, "k1", secret)
                    .map_err(|e| RelayError::Crypto(e.to_string()))?;
                secret.zeroize();
                let key_entry = build_key_entry(
                    &current,
                    &device.device,
                    &device.sign_seed,
                    "k1",
                    &committed.commit,
                    now_ms,
                )
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
                append_dev_entry_ws(&mut dev_ws, account_id, &key_entry, timeout).await?;
                current
                    .append(&key_entry)
                    .map_err(|e| RelayError::Crypto(e.to_string()))?;
                let rbox = current
                    .account_rbox()
                    .ok_or_else(|| RelayError::Crypto("Missing account rbox".into()))?;
                let escrow_g = build_grant(&committed, account_id, &rbox, device, &current)
                    .map_err(|e| RelayError::Crypto(e.to_string()))?;
                send_grant_ws(&mut dev_ws, &escrow_g, timeout).await?;
                for peer in current.active_devices(None) {
                    let g = build_grant(&committed, &peer.device, &peer.box_pub, device, &current)
                        .map_err(|e| RelayError::Crypto(e.to_string()))?;
                    send_grant_ws(&mut dev_ws, &g, timeout).await?;
                }
                let active_entry = build_key_active_entry(
                    &current,
                    &device.device,
                    &device.sign_seed,
                    "k1",
                    now_ms,
                )
                .map_err(|e| RelayError::Crypto(e.to_string()))?;
                append_dev_entry_ws(&mut dev_ws, account_id, &active_entry, timeout).await?;
                current
                    .append(&active_entry)
                    .map_err(|e| RelayError::Crypto(e.to_string()))?;
            } else {
                for mat in &escrow {
                    let g = build_grant(mat, &device.device, &device.box_public, device, &current)
                        .map_err(|e| RelayError::Crypto(e.to_string()))?;
                    send_grant_ws(&mut dev_ws, &g, timeout).await?;
                }
            }

            // Confirm recipient grants are durably readable by the new device.
            let verify_grants =
                fetch_all_grants_ws(&mut dev_ws, account_id, &device.device, timeout).await?;
            let active_key_id = current
                .active_account_key()
                .ok_or_else(|| RelayError::Crypto("missing_key: no active account key".into()))?;
            let mut verified_active = false;
            for raw_g in &verify_grants {
                if let Ok(opened) = open_grant(raw_g, &current, device)
                    && opened.scope == current.account()
                    && opened.key == active_key_id
                {
                    verified_active = true;
                    break;
                }
            }
            if !verified_active {
                return Err(RelayError::Crypto(
                    "missing_key: joined device could not read back its active account key grant"
                        .into(),
                ));
            }
            // Only clients of this installation. Another active client remains, because this device is one.
            let retired: Vec<(String, Vec<CutoffItem>)> = retire_self_devices
                .iter()
                .filter(|id| **id != device.device)
                .filter(|id| current.get(id).is_some_and(|info| info.role == DeviceRole::Client))
                .map(|id| (id.clone(), Vec::new()))
                .collect();
            let mut final_list = current;
            revoke_and_rotate(&mut dev_ws, device, &mut final_list, &retired, now_ms, timeout).await?;
            Ok(final_list.entries().to_vec())
        }
        .await;
        let _ = dev_ws.close(None).await;
        return enrolled;
    }
    Err(RelayError::Protocol(
        "Failed to join device after repeated sequence conflicts".into(),
    ))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resumable_ndjson_read_survives_cancellation_mid_frame() {
        let (mut tx, rx) = tokio::io::duplex(64);
        // Tiny buffer forces the frame to span several `fill_buf` rounds.
        let mut reader = BufReader::with_capacity(8, rx);
        let mut partial = Vec::new();

        tx.write_all(b"{\"t\":\"hel").await.unwrap();
        // Dropped while the frame is still incomplete, exactly as `tokio::select!` drops the
        // read when the outbound or shutdown branch wins the race.
        let cancelled = tokio::time::timeout(
            Duration::from_millis(50),
            read_ndjson_line_resumable(&mut reader, &mut partial, Duration::from_secs(5)),
        )
        .await;
        assert!(cancelled.is_err(), "incomplete frame must still be pending");
        assert!(!partial.is_empty(), "consumed bytes must be retained, not dropped");

        tx.write_all(b"lo\"}\r\n{\"t\":\"next\"}\n").await.unwrap();
        let first = read_ndjson_line_resumable(&mut reader, &mut partial, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(first, "{\"t\":\"hello\"}");
        let second = read_ndjson_line_resumable(&mut reader, &mut partial, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(second, "{\"t\":\"next\"}");
        assert!(partial.is_empty());
    }
}
