//! E2E WebSocket relay client (exponential backoff, heartbeat, §11.10 challenge-auth,
//! encrypted frame dispatch) and local Unix-socket / loopback direct peer transport.

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, info, warn};

use crate::agent_session;
use crate::crypto::{relay_auth_response, DeviceIdentity, RelayAuthChallenge};
use crate::identity_ext::ListCheckpoint;
use crate::protocol::{
    CommandEnvelope, DiscoveryEnvelope, FrameEnvelope, RecordEnvelope, MAX_ENVELOPE_BYTES,
};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(25);
pub const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
pub const MAX_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Debug, Error)]
pub enum RelayError {
    #[error("websocket error: {0}")]
    WebSocket(#[from] tokio_tungstenite::tungstenite::Error),
    #[error("crypto error: {0}")]
    Crypto(#[from] crate::crypto::CryptoError),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("frame exceeds MAX_ENVELOPE_BYTES ({MAX_ENVELOPE_BYTES})")]
    FrameTooLarge,
    #[error("protocol error: {0}")]
    Protocol(String),
}

/// Exponential backoff state machine (1s -> 2s -> 4s ... capped at 60s).
#[derive(Debug, Clone)]
pub struct BackoffSchedule {
    current: Duration,
    max: Duration,
}

impl BackoffSchedule {
    pub fn new(initial: Duration, max: Duration) -> Self {
        Self {
            current: initial,
            max,
        }
    }

    pub fn next_delay(&mut self) -> Duration {
        let d = self.current;
        self.current = (self.current * 2).min(self.max);
        d
    }

    pub fn reset(&mut self) {
        self.current = INITIAL_BACKOFF;
    }
}

impl Default for BackoffSchedule {
    fn default() -> Self {
        Self::new(INITIAL_BACKOFF, MAX_BACKOFF)
    }
}

/// Decoded top-level wire message from the Bosun relay.
#[derive(Debug, Clone, PartialEq)]
pub enum RelayInbound {
    Challenge(RelayAuthChallenge),
    Discovery(DiscoveryEnvelope),
    Command(CommandEnvelope),
    Record(RecordEnvelope),
    Frame(FrameEnvelope),
    Presence {
        device: String,
        online: bool,
        last_seen: Option<i64>,
    },
    Raw(Value),
}

/// Parses a raw relay JSON text frame into a typed `RelayInbound` enum.
pub fn parse_relay_frame(text: &str) -> Result<RelayInbound, RelayError> {
    if text.len() > MAX_ENVELOPE_BYTES {
        return Err(RelayError::FrameTooLarge);
    }
    let val: Value = serde_json::from_str(text)?;
    let kind = val.get("t").and_then(Value::as_str).unwrap_or_default();
    match kind {
        "challenge" => {
            let challenge: RelayAuthChallenge = serde_json::from_value(val)?;
            Ok(RelayInbound::Challenge(challenge))
        }
        "disc" => Ok(RelayInbound::Discovery(serde_json::from_value(val)?)),
        "cmd" => Ok(RelayInbound::Command(serde_json::from_value(val)?)),
        "rec" => Ok(RelayInbound::Record(serde_json::from_value(val)?)),
        "frm" => Ok(RelayInbound::Frame(serde_json::from_value(val)?)),
        "presence" => {
            let device = val["device"]
                .as_str()
                .ok_or_else(|| RelayError::Protocol("presence missing device".into()))?
                .to_owned();
            let online = val["online"].as_bool().unwrap_or(false);
            let last_seen = val["lastSeen"].as_i64();
            Ok(RelayInbound::Presence {
                device,
                online,
                last_seen,
            })
        }
        _ => Ok(RelayInbound::Raw(val)),
    }
}

/// Configuration for the WebSocket relay client.
#[derive(Debug, Clone)]
pub struct RelayConfig {
    pub url: String,
    pub account_id: String,
    pub identity: DeviceIdentity,
}

/// Holds back records, grants and metadata when many are due at once, for example the threads of a machine that just
/// joined an account. All devices of an account share the relay's message rate, and the relay cuts a connection that
/// sends too much. Everything else, such as the text of a running answer, goes out at once.
struct BulkPacer {
    waiting: VecDeque<String>,
    tokens: f64,
    refilled: Instant,
}

impl BulkPacer {
    /// The oldest supported relay allows 32 unhandled messages on a connection, and 250 a second for an account.
    const BURST: f64 = 24.0;
    const PER_SECOND: f64 = 80.0;

    fn new() -> Self {
        Self { waiting: VecDeque::new(), tokens: Self::BURST, refilled: Instant::now() }
    }

    fn is_bulk(raw: &str) -> bool {
        #[derive(Deserialize)]
        struct Kind<'a> {
            #[serde(borrow, default)]
            t: std::borrow::Cow<'a, str>,
        }
        serde_json::from_str::<Kind>(raw).is_ok_and(|kind| matches!(&*kind.t, "rec" | "grant" | "meta" | "meta_publish"))
    }

    /// Returns the message if it can go out now. Bulk messages keep their order.
    fn accept(&mut self, raw: String) -> Option<String> {
        if !Self::is_bulk(&raw) {
            return Some(raw);
        }
        self.waiting.push_back(raw);
        self.next()
    }

    fn next(&mut self) -> Option<String> {
        let now = Instant::now();
        self.tokens = Self::BURST.min(self.tokens + now.duration_since(self.refilled).as_secs_f64() * Self::PER_SECOND);
        self.refilled = now;
        if self.waiting.is_empty() || self.tokens < 1.0 {
            return None;
        }
        self.tokens -= 1.0;
        self.waiting.pop_front()
    }

    fn due(&self) -> Option<Instant> {
        (!self.waiting.is_empty())
            .then(|| self.refilled + Duration::from_secs_f64((1.0 - self.tokens).max(0.0) / Self::PER_SECOND + 0.001))
    }
}

/// Connects to the Bosun WebSocket relay with automatic exponential backoff,
/// heartbeat pings, §11.10 signed challenge authentication, and E2E frame dispatch.
pub async fn run_relay_loop(
    config: RelayConfig,
    inbound_tx: mpsc::UnboundedSender<RelayInbound>,
    mut outbound_rx: mpsc::UnboundedReceiver<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff = BackoffSchedule::default();
    let mut bulk = BulkPacer::new();
    let mut overloaded = false;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        info!(url = %config.url, device = %config.identity.device, "connecting to Bosun relay");
        match tokio_tungstenite::connect_async(&config.url).await {
            Ok((ws_stream, _)) => {
                info!(url = %config.url, "connected to Bosun relay");
                // The relay cut the last connection for too many messages. An early retry would be cut again.
                if !std::mem::take(&mut overloaded) {
                    backoff.reset();
                }
                let (mut ws_tx, mut ws_rx) = ws_stream.split();
                let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
                heartbeat.tick().await; // consume initial tick

                loop {
                    let due = bulk.due();
                    tokio::select! {
                        _ = shutdown_rx.changed() => {
                            if *shutdown_rx.borrow() {
                                let _ = ws_tx.send(Message::Close(None)).await;
                                return;
                            }
                        }
                        _ = heartbeat.tick() => {
                            if let Err(err) = ws_tx.send(Message::Ping(Vec::new().into())).await {
                                warn!(error = %err, "relay heartbeat ping failed");
                                break;
                            }
                        }
                        Some(out_json) = outbound_rx.recv() => {
                            if out_json.len() > MAX_ENVELOPE_BYTES {
                                warn!("dropping outbound frame exceeding MAX_ENVELOPE_BYTES");
                                continue;
                            }
                            let Some(out_json) = bulk.accept(out_json) else { continue };
                            if let Err(err) = ws_tx.send(Message::Text(out_json.into())).await {
                                warn!(error = %err, "relay send failed");
                                break;
                            }
                        }
                        _ = async { tokio::time::sleep_until(due.unwrap()).await }, if due.is_some() => {
                            let Some(out_json) = bulk.next() else { continue };
                            if let Err(err) = ws_tx.send(Message::Text(out_json.into())).await {
                                warn!(error = %err, "relay send failed");
                                break;
                            }
                        }
                        msg = ws_rx.next() => {
                            match msg {
                                Some(Ok(Message::Text(text))) => {
                                    match parse_relay_frame(text.as_str()) {
                                        Ok(RelayInbound::Challenge(challenge)) => {
                                            match relay_auth_response(&config.account_id, &config.identity, &challenge) {
                                                Ok(auth) => {
                                                    if let Ok(encoded) = serde_json::to_string(&auth) {
                                                        if let Err(err) = ws_tx.send(Message::Text(encoded.into())).await {
                                                            warn!(error = %err, "failed sending relay auth response");
                                                            break;
                                                        }
                                                    }
                                                }
                                                Err(err) => {
                                                    warn!(error = %err, "failed signing relay challenge");
                                                    break;
                                                }
                                            }
                                        }
                                        Ok(frame) => {
                                            let _ = inbound_tx.send(frame);
                                        }
                                        Err(err) => {
                                            debug!(error = %err, "ignoring malformed relay frame");
                                        }
                                    }
                                }
                                Some(Ok(Message::Ping(payload))) => {
                                    let _ = ws_tx.send(Message::Pong(payload)).await;
                                }
                                Some(Ok(Message::Pong(_))) => {}
                                Some(Ok(Message::Close(Some(frame)))) if u16::from(frame.code) == 1013 => {
                                    warn!("relay closed the connection: too many messages");
                                    overloaded = true;
                                    break;
                                }
                                Some(Ok(Message::Close(_))) | None => {
                                    warn!("relay connection closed");
                                    break;
                                }
                                Some(Err(err)) => {
                                    warn!(error = %err, "relay read error");
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            Err(err) => {
                warn!(url = %config.url, error = %err, "relay connect failed");
            }
        }

        let delay = backoff.next_delay();
        debug!(delay_ms = delay.as_millis() as u64, "backing off before relay reconnect");
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

// ---------------------------------------------------------------------------
// Local Unix-Domain-Socket Direct Peer & CLI IPC Transport
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "method", rename_all = "snake_case")]
pub enum LocalIpcRequest {
    Ping,
    /// The account added this machine to its device list at `checkpoint`.
    JoinCommit {
        account: String,
        relay: String,
        checkpoint: ListCheckpoint,
    },
    TaskList,
    TaskSpawn {
        runtime: String,
        prompt: String,
        target: Option<String>,
        mode: Option<String>,
        parent_thread: Option<String>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        effort: Option<String>,
    },
    TaskSend {
        thread_id: String,
        text: String,
        steer: bool,
    },
    TaskStatus {
        task_id: String,
    },
    TaskReport {
        task_id: String,
        phase: String,
        #[serde(default)]
        now: Option<String>,
        #[serde(default)]
        question: Option<String>,
        #[serde(default)]
        options: Vec<String>,
        #[serde(default)]
        artifact: Option<String>,
        #[serde(default)]
        summary: Option<String>,
    },
    TaskPlanGet {
        thread_id: String,
    },
    TaskPlanSet {
        thread_id: String,
        title: String,
        summary: String,
        #[serde(default)]
        markdown: Option<String>,
        #[serde(default)]
        steps: Vec<String>,
        #[serde(default)]
        expected_revision: Option<u64>,
        #[serde(default)]
        updated_by: Option<String>,
    },
    TaskQuestionAnswer {
        task_id: String,
        question_id: String,
        text: String,
        #[serde(default)]
        answered_by: Option<String>,
    },
    TaskPeerSend {
        from_task: String,
        to_task: String,
        text: String,
    },
    TaskCancel {
        task_id: String,
        #[serde(default)]
        reason: Option<String>,
    },
    TaskWait {
        task_id: String,
        #[serde(default)]
        timeout_ms: Option<u64>,
    },
    PeerEnvelope {
        envelope: CommandEnvelope,
    },
    ArtifactPush {
        thread_id: String,
        artifact: crate::artifacts::PublishRequest,
    },
    ArtifactList {
        thread_id: String,
        include_deleted: bool,
    },
    ArtifactRemove {
        thread_id: String,
        id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalIpcResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl LocalIpcResponse {
    pub fn ok(data: Value) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(msg.into()),
        }
    }
}

pub type LocalIpcHandler = Arc<
    dyn Fn(LocalIpcRequest) -> std::pin::Pin<Box<dyn std::future::Future<Output = LocalIpcResponse> + Send>>
        + Send
        + Sync,
>;

/// Local Unix-domain-socket server (`~/.bosun/bosund.sock`, mode `0600`) for direct same-host
/// CLI & peer messaging without round-tripping through a remote relay.
pub struct LocalPeerServer {
    socket_path: PathBuf,
}

impl LocalPeerServer {
    pub fn new(socket_path: impl Into<PathBuf>) -> Self {
        Self {
            socket_path: socket_path.into(),
        }
    }

    pub async fn serve(
        self,
        handler: LocalIpcHandler,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(), RelayError> {
        if self.socket_path.exists() {
            let _ = std::fs::remove_file(&self.socket_path);
        }
        let listener = UnixListener::bind(&self.socket_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(
                &self.socket_path,
                std::fs::Permissions::from_mode(0o600),
            );
        }
        info!(socket = %self.socket_path.display(), "local direct peer IPC listener ready");

        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _)) => {
                            let h = Arc::clone(&handler);
                            tokio::spawn(async move {
                                handle_local_stream(stream, h).await;
                            });
                        }
                        Err(err) => {
                            warn!(error = %err, "local socket accept error");
                        }
                    }
                }
            }
        }

        let _ = std::fs::remove_file(&self.socket_path);
        Ok(())
    }
}

async fn handle_local_stream(stream: UnixStream, handler: LocalIpcHandler) {
    let caller = stream.peer_cred().ok().and_then(|peer| peer.pid()).and_then(|pid| u32::try_from(pid).ok());
    let (read_half, mut write_half) = stream.into_split();
    let mut lines = BufReader::new(read_half).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<LocalIpcRequest>(&line) {
            Ok(req) => {
                let session = serde_json::from_str::<Value>(&line).ok();
                let session = session.as_ref().and_then(|raw| raw["session"].as_str());
                match agent_session::refusal(caller, session, &req) {
                    Some(refused) => LocalIpcResponse::err(refused),
                    None => handler(req).await,
                }
            }
            Err(err) => LocalIpcResponse::err(format!("invalid local IPC request: {err}")),
        };
        let encoded = serde_json::to_string(&resp)
            .unwrap_or_else(|_| json!({"ok": false, "error": "encode error"}).to_string());
        if write_half
            .write_all(format!("{encoded}\n").as_bytes())
            .await
            .is_err()
        {
            break;
        }
        let _ = write_half.flush().await;
    }
}

/// Client for sending framed JSON requests to a running `bosund` instance over `~/.bosun/bosund.sock`.
pub async fn send_local_ipc(
    socket_path: &Path,
    request: &LocalIpcRequest,
) -> Result<LocalIpcResponse, RelayError> {
    let stream = UnixStream::connect(socket_path).await?;
    send_local_ipc_on_stream(stream, request).await
}

/// Sends one framed JSON IPC request over an already-connected Unix stream.
pub async fn send_local_ipc_on_stream(
    stream: UnixStream,
    request: &LocalIpcRequest,
) -> Result<LocalIpcResponse, RelayError> {
    let (read_half, mut write_half) = stream.into_split();
    let mut line = serde_json::to_value(request)?;
    if let Some(session) = std::env::var(agent_session::TOKEN_ENV).ok().filter(|session| !session.is_empty()) {
        line["session"] = session.into();
    }
    write_half
        .write_all(format!("{line}\n").as_bytes())
        .await?;
    write_half.flush().await?;

    let mut lines = BufReader::new(read_half).lines();
    let reply = lines
        .next_line()
        .await?
        .ok_or_else(|| RelayError::Protocol("local IPC closed without response".into()))?;
    Ok(serde_json::from_str(&reply)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn backoff_doubles_and_caps_at_60s() {
        let mut b = BackoffSchedule::default();
        assert_eq!(b.next_delay(), Duration::from_secs(1));
        assert_eq!(b.next_delay(), Duration::from_secs(2));
        assert_eq!(b.next_delay(), Duration::from_secs(4));
        assert_eq!(b.next_delay(), Duration::from_secs(8));
        assert_eq!(b.next_delay(), Duration::from_secs(16));
        assert_eq!(b.next_delay(), Duration::from_secs(32));
        assert_eq!(b.next_delay(), Duration::from_secs(60));
        assert_eq!(b.next_delay(), Duration::from_secs(60));
        b.reset();
        assert_eq!(b.next_delay(), Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn a_backlog_goes_out_in_order_below_the_relays_rate_and_live_text_does_not_wait() {
        let mut pacer = BulkPacer::new();
        let record = |n: usize| format!(r#"{{"v":0,"t":"rec","seq":{n}}}"#);
        let mut sent: Vec<String> = (0..200).filter_map(|n| pacer.accept(record(n))).collect();
        assert_eq!(sent.len(), 24);
        assert!(pacer.accept(r#"{"v":0,"t":"frm"}"#.to_owned()).is_some());
        let started = Instant::now();
        while let Some(due) = pacer.due() {
            tokio::time::sleep_until(due).await;
            sent.extend(pacer.next());
        }
        assert_eq!(sent, (0..200).map(record).collect::<Vec<_>>());
        let seconds = started.elapsed().as_secs_f64();
        assert!((2.0..3.0).contains(&seconds), "{seconds}");
    }

    #[test]
    fn parse_relay_frame_dispatches_all_v0_types_and_rejects_oversize() {
        let ch = parse_relay_frame(
            r#"{"v":0,"t":"challenge","nonce":"qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo","relay":"https://relay.bosun.test","at":1734000000000}"#,
        )
        .unwrap();
        assert!(matches!(ch, RelayInbound::Challenge(_)));

        let pr = parse_relay_frame(
            r#"{"v":0,"t":"presence","device":"dev_cc5gqlek2e2rhfy6rnliqgvlrp","online":true,"lastSeen":1734000000000}"#,
        )
        .unwrap();
        assert!(matches!(
            pr,
            RelayInbound::Presence { online: true, .. }
        ));

        let huge = "x".repeat(MAX_ENVELOPE_BYTES + 1);
        assert!(matches!(
            parse_relay_frame(&huge),
            Err(RelayError::FrameTooLarge)
        ));
    }

    #[tokio::test]
    async fn local_unix_socket_direct_peer_roundtrip() {
        let (server_stream, client_stream) = UnixStream::pair().unwrap();
        let handler: LocalIpcHandler = Arc::new(|req| {
            Box::pin(async move {
                match req {
                    LocalIpcRequest::Ping => LocalIpcResponse::ok(json!({"pong": true})),
                    LocalIpcRequest::TaskList => LocalIpcResponse::ok(json!({"tasks": []})),
                    other => LocalIpcResponse::ok(json!({"echo": other})),
                }
            })
        });

        let server_task = tokio::spawn(handle_local_stream(server_stream, handler));
        let resp = send_local_ipc_on_stream(client_stream, &LocalIpcRequest::Ping)
            .await
            .unwrap();
        assert!(resp.ok);
        assert_eq!(resp.data.unwrap()["pong"], true);
        let _ = server_task.await;

        // Also verify filesystem UnixListener::bind + UnixStream::connect when the host sandbox permits it.
        let dir = tempdir().unwrap();
        let sock = dir.path().join("bosund.sock");
        if let Ok(probe_listener) = UnixListener::bind(&sock) {
            let can_connect = UnixStream::connect(&sock).await.is_ok();
            drop(probe_listener);
            let _ = std::fs::remove_file(&sock);
            if can_connect {
                let (tx, rx) = watch::channel(false);
                let h2: LocalIpcHandler = Arc::new(|_| {
                    Box::pin(async { LocalIpcResponse::ok(json!({"bound": true})) })
                });
                let server = LocalPeerServer::new(sock.clone());
                let handle = tokio::spawn(async move { server.serve(h2, rx).await });
                for _ in 0..20 {
                    if sock.exists() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let r2 = send_local_ipc(&sock, &LocalIpcRequest::Ping).await.unwrap();
                assert!(r2.ok);
                assert_eq!(r2.data.unwrap()["bound"], true);
                let _ = tx.send(true);
                let _ = handle.await;
            }
        }
    }
}
