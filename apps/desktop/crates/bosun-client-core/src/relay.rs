//! Live Bosun Relay WebSocket client (`tokio-tungstenite` + `rustls`), implementing the
//! `apps/account` / `apps/relay` wire protocol:
//! `hello` -> `challenge` -> signed `auth` (`relay_auth_response`) -> `welcome` ->
//! `devs` sync, `grants` fetch, `discs` discovery, `sub` thread catch-up/live streaming,
//! `cmd` submission + `ack`, and exponential backoff reconnection.

use std::sync::Arc;
use std::time::Duration;

use bosun_crypto::{b64u, from_b64u_fixed};
use bosun_protocol::{
    CommandEnvelope, DeviceIdentity, ListCheckpoint, MetaEnvelope, MetaStreamCursor,
    RelayAuthChallenge, RelayAuthMode, build_command, open_command, parse_meta_stream_cursor,
    relay_auth_response,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tracing::{debug, warn};
use url::Url;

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
    #[error("Relay channel closed")]
    Closed,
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
    },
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
    },
    Message(RelayWireMessage),
    Disconnected {
        reason: String,
        next_retry_ms: u64,
    },
}

/// Parses a JSON text frame from the relay into a typed `RelayWireMessage`.
pub fn parse_relay_message(text: &str) -> Result<RelayWireMessage, RelayError> {
    let val: Value =
        serde_json::from_str(text).map_err(|e| RelayError::Protocol(e.to_string()))?;
    let msg_type = val
        .get("t")
        .and_then(Value::as_str)
        .ok_or_else(|| RelayError::Protocol("Relay message missing 't' field".into()))?;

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
            Ok(RelayWireMessage::Welcome {
                device,
                online,
                meta_resume,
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
            Ok(RelayWireMessage::Error { code, message })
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
        self.send(RelayOutbound::Raw(env)).await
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
            loop {
                if *shut_rx.borrow() {
                    break;
                }
                attempt = attempt.saturating_add(1);
                let _ = ev_tx.send(RelayEvent::Connecting { attempt }).await;

                match run_single_session(&config, &mut out_rx, &ev_tx, &mut shut_rx).await {
                    Ok(()) => {
                        // Clean shutdown requested.
                        break;
                    }
                    Err(err) => {
                        let delay = config.backoff.delay_for_attempt(attempt);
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

        let (device, online, meta_resume) = perform_handshake(&config, &mut ws).await?;

        let (out_tx, mut out_rx) = mpsc::channel::<RelayOutbound>(128);
        let (ev_tx, ev_rx) = mpsc::channel::<RelayEvent>(256);
        let (shut_tx, mut shut_rx) = watch::channel(false);

        let _ = ev_tx
            .send(RelayEvent::Connected {
                device: device.clone(),
                online: online.clone(),
                meta_resume,
            })
            .await;

        tokio::spawn(async move {
            let res = pump_session(ws, &mut out_rx, &ev_tx, &mut shut_rx).await;
            if let Err(err) = res {
                let _ = ev_tx
                    .send(RelayEvent::Disconnected {
                        reason: err.to_string(),
                        next_retry_ms: 0,
                    })
                    .await;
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
) -> Result<(), RelayError> {
    let url = config.validate_url()?;
    let (mut ws, _) = tokio::time::timeout(config.handshake_timeout, connect_async(url.as_str()))
        .await
        .map_err(|_| RelayError::Transport("Connection timed out".into()))?
        .map_err(|e| RelayError::Transport(e.to_string()))?;

    let (device, online, meta_resume) = perform_handshake(config, &mut ws).await?;
    let _ = ev_tx
        .send(RelayEvent::Connected {
            device,
            online,
            meta_resume,
        })
        .await;

    // Higher layers (`ClientEngine`) drive ordered incremental `devs` -> `grants` + `discs` + `sub`
    // paging from verified persisted cursors on receiving `RelayEvent::Connected`.
    pump_session(ws, out_rx, ev_tx, shut_rx).await
}

async fn perform_handshake<S>(
    config: &RelayClientConfig,
    ws: &mut tokio_tungstenite::WebSocketStream<S>,
) -> Result<(String, Vec<String>, bool), RelayError>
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
        } => Ok((device, online, meta_resume)),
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
                } => Ok((device, online, meta_resume)),
                RelayWireMessage::Error { code, message } => {
                    Err(RelayError::AuthFailed(format!("{code}: {message}")))
                }
                other => Err(RelayError::AuthFailed(format!(
                    "Expected welcome after auth, got {other:?}"
                ))),
            }
        }
        RelayWireMessage::Error { code, message } => {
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
        Some(Ok(Message::Close(cf))) => Err(RelayError::Transport(format!(
            "Relay closed socket during handshake: {cf:?}"
        ))),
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
    out_rx: &mut mpsc::Receiver<RelayOutbound>,
    ev_tx: &mpsc::Sender<RelayEvent>,
    shut_rx: &mut watch::Receiver<bool>,
) -> Result<(), RelayError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut ping_interval = tokio::time::interval(Duration::from_secs(25));
    ping_interval.tick().await;

    loop {
        tokio::select! {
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
                let text = msg.to_wire_json()?;
                ws.send(Message::Text(text.into()))
                    .await
                    .map_err(|e| RelayError::Transport(e.to_string()))?;
            }
            maybe_in = ws.next() => {
                match maybe_in {
                    Some(Ok(Message::Text(text))) => {
                        match parse_relay_message(text.as_str()) {
                            Ok(parsed) => {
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
                    Some(Ok(Message::Close(_))) => {
                        return Err(RelayError::Transport("Relay closed connection".into()));
                    }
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
