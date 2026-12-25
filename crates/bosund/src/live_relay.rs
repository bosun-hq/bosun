//! The connection to the live relay of a split deployment (protocol §11.12). It carries terminals and
//! development servers, which the account service passes on to nobody there. The account's session starts it
//! once its mailbox is drained, signs it in, and ends it.

use std::collections::HashMap;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tracing::{debug, info};

use crate::crypto::{DeviceIdentity, b64u, canonical_bytes, ed25519_sign, from_b64u_fixed, random_bytes, sha256_parts};
use crate::direct_lan::{PeerOutboundQueue, system_now_ms};

const REQUEST_TIMEOUT_MS: i64 = 10_000;
/// The account service signs a new pass at most this often.
const TOKEN_REQUEST_MS: i64 = 10_000;
const MAX_RETRY_MS: i64 = 30_000;
/// Another connection of this device took over.
const REPLACED: u16 = 4409;
const RESTARTING: u16 = 1012;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(crate) enum LiveRelayEvent {
    /// `relay_token_request` has to go to the account service.
    TokenWanted,
    /// `device_direct`, `direct_presence` or `error`, as the relay sent it.
    Message(String),
}

pub(crate) struct LiveRelay {
    outbound: mpsc::UnboundedSender<String>,
    tokens: mpsc::UnboundedSender<String>,
    task: JoinHandle<()>,
}

impl LiveRelay {
    /// `origin` is what the authenticated welcome of the account service named.
    pub(crate) fn start(
        origin: String,
        account: String,
        identity: DeviceIdentity,
        events: mpsc::UnboundedSender<LiveRelayEvent>,
    ) -> Self {
        let (outbound, outbound_rx) = mpsc::unbounded_channel();
        let (tokens, tokens_rx) = mpsc::unbounded_channel();
        let door = Door { origin, account, identity, tokens: tokens_rx, events, asked_at: i64::MIN };
        Self { outbound, tokens, task: tokio::spawn(run(door, outbound_rx)) }
    }

    /// Sends a `device_direct` message. One that finds no connection is dropped, as nothing keeps live messages.
    pub(crate) fn send(&self, text: String) {
        let _ = self.outbound.send(text);
    }

    pub(crate) fn receive_token(&self, message: &Value) {
        if let Some(token) = message["token"].as_str() {
            let _ = self.tokens.send(token.to_owned());
        }
    }
}

impl Drop for LiveRelay {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// What it takes to get in.
struct Door {
    origin: String,
    account: String,
    identity: DeviceIdentity,
    tokens: mpsc::UnboundedReceiver<String>,
    events: mpsc::UnboundedSender<LiveRelayEvent>,
    asked_at: i64,
}

enum Ended {
    Replaced,
    Lost { was_open: bool, wait_ms: i64, why: String },
}

fn lost(why: impl Into<String>) -> Ended {
    Ended::Lost { was_open: false, wait_ms: 0, why: why.into() }
}

async fn run(mut door: Door, mut outbound: mpsc::UnboundedReceiver<String>) {
    let mut failures: u32 = 0;
    loop {
        let opened = {
            let open = door.open();
            tokio::pin!(open);
            loop {
                tokio::select! {
                    opened = &mut open => break opened,
                    unsent = outbound.recv() => if unsent.is_none() { return },
                }
            }
        };
        let ended = match opened {
            Ok((socket, expires_at)) => {
                info!(origin = %door.origin, "connected to the live relay");
                Connection::new(socket, expires_at).serve(&mut door, &mut outbound).await
            }
            Err(ended) => ended,
        };
        let Ended::Lost { was_open, wait_ms, why } = ended else {
            info!("another connection of this machine took over at the live relay");
            return;
        };
        failures = if was_open { 0 } else { failures.saturating_add(1) };
        let most = (250_i64 << failures.min(7)).min(MAX_RETRY_MS);
        let delay = wait_ms + i64::from(u16::from_le_bytes(random_bytes::<2>())) * most / i64::from(u16::MAX);
        debug!(%why, delay, "not connected to the live relay");
        let sleep = tokio::time::sleep(Duration::from_millis(delay.unsigned_abs()));
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => break,
                unsent = outbound.recv() => if unsent.is_none() { return },
            }
        }
    }
}

/// When a pass ends, in milliseconds. The rest of it is the relay's business.
fn expiration(token: &str) -> Option<i64> {
    let mut parts = token.split('.');
    let (_, payload, _, None) = (parts.next()?, parts.next()?, parts.next()?, parts.next()) else {
        return None;
    };
    let payload: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    payload["exp"].as_i64()?.checked_mul(1000)
}

fn is_message(message: &Value, kind: &str, fields: usize) -> bool {
    message["v"] == 0 && message["t"] == kind && message.as_object().is_some_and(|object| object.len() == fields)
}

fn close_of(message: Option<Result<Message, tokio_tungstenite::tungstenite::Error>>) -> Ended {
    match message {
        Some(Ok(Message::Close(Some(frame)))) => match u16::from(frame.code) {
            REPLACED => Ended::Replaced,
            code => {
                // A relay that restarts says how long the others may wait, so they don't all come at once.
                let wait_ms = frame.reason.strip_prefix("going_away:").and_then(|ms| ms.parse().ok());
                let wait_ms = wait_ms.filter(|ms| code == RESTARTING && (250..=5000).contains(ms)).unwrap_or(0);
                Ended::Lost { was_open: false, wait_ms, why: format!("closed with {code}") }
            }
        },
        Some(Err(err)) => lost(err.to_string()),
        Some(Ok(_)) => lost("an unexpected message"),
        None => lost("the connection ended"),
    }
}

async fn next_json(socket: &mut Socket) -> Result<Value, Ended> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => return serde_json::from_str(&text).map_err(|_| lost("no JSON")),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            other => return Err(close_of(other)),
        }
    }
}

async fn write(socket: &mut Socket, message: &Value) -> Result<(), Ended> {
    socket.send(Message::Text(message.to_string())).await.map_err(|err| lost(err.to_string()))
}

impl Door {
    fn ask_for_token(&mut self) -> Result<(), Ended> {
        self.asked_at = system_now_ms();
        self.events.send(LiveRelayEvent::TokenWanted).map_err(|_| lost("the session ended"))
    }

    async fn open(&mut self) -> Result<(Socket, i64), Ended> {
        let wait = self.asked_at.saturating_add(TOKEN_REQUEST_MS).saturating_sub(system_now_ms());
        if self.asked_at > 0 && wait > 0 {
            tokio::time::sleep(Duration::from_millis(wait.unsigned_abs())).await;
        }
        while self.tokens.try_recv().is_ok() {}
        self.ask_for_token()?;
        let timeout = Duration::from_millis(REQUEST_TIMEOUT_MS.unsigned_abs());
        let token = tokio::time::timeout(timeout, self.tokens.recv()).await.ok().flatten().ok_or_else(|| lost("no pass"))?;
        let expires_at = expiration(&token).filter(|at| *at > system_now_ms()).ok_or_else(|| lost("a pass that has ended"))?;
        let socket = tokio::time::timeout(timeout, self.sign_in(token)).await.map_err(|_| lost("no answer"))??;
        Ok((socket, expires_at))
    }

    async fn sign_in(&self, token: String) -> Result<Socket, Ended> {
        let Self { origin, account, identity, .. } = self;
        let device = &identity.device;
        let (mut socket, _) = tokio_tungstenite::connect_async(format!("{origin}/ws")).await.map_err(|err| lost(err.to_string()))?;
        write(&mut socket, &json!({ "v": 0, "t": "hello", "mode": "device", "account": account, "device": device })).await?;
        let challenge = next_json(&mut socket).await?;
        let (nonce, at) = (challenge["nonce"].as_str().unwrap_or_default(), challenge["at"].as_u64());
        if !is_message(&challenge, "challenge", 5) || challenge["relay"] != origin.as_str() || from_b64u_fixed::<32>(nonce).is_err() {
            return Err(lost("no valid challenge"));
        }
        let at = at.ok_or_else(|| lost("no valid challenge"))?;
        let statement = canonical_bytes(&json!({
            "v": 0, "t": "relay_transport_auth", "relay": origin, "account": account, "device": device, "nonce": nonce, "at": at,
        }))
        .map_err(|_| lost("no valid challenge"))?;
        let sig = b64u(&ed25519_sign(&identity.sign_seed, &sha256_parts(&[&statement])));
        write(&mut socket, &json!({ "v": 0, "t": "auth", "token": token, "sig": sig })).await?;
        if !is_message(&next_json(&mut socket).await?, "welcome", 2) {
            return Err(lost("refused"));
        }
        write(&mut socket, &json!({ "v": 0, "t": "direct_flow", "version": 1 })).await?;
        Ok(socket)
    }
}

struct Connection {
    socket: Socket,
    expires_at: i64,
    /// Whether the relay says what it took. Unknown at first.
    confirms: Option<bool>,
    /// By when the relay has to answer the last request.
    answer_by: Option<i64>,
    /// The end of the pass that was sent and not confirmed yet.
    renewing: Option<i64>,
    renew_at: i64,
    queues: HashMap<String, PeerOutboundQueue>,
    queued_bytes: usize,
}

impl Connection {
    fn new(socket: Socket, expires_at: i64) -> Self {
        Self {
            socket,
            expires_at,
            confirms: None,
            answer_by: Some(system_now_ms() + REQUEST_TIMEOUT_MS),
            renewing: None,
            renew_at: renewal(expires_at),
            queues: HashMap::new(),
            queued_bytes: 0,
        }
    }

    async fn serve(mut self, door: &mut Door, outbound: &mut mpsc::UnboundedReceiver<String>) -> Ended {
        let ended = loop {
            if let Err(ended) = self.step(door, outbound).await {
                break ended;
            }
        };
        match ended {
            Ended::Lost { wait_ms, why, .. } => Ended::Lost { was_open: self.confirms.is_some(), wait_ms, why },
            Ended::Replaced => Ended::Replaced,
        }
    }

    async fn step(&mut self, door: &mut Door, outbound: &mut mpsc::UnboundedReceiver<String>) -> Result<(), Ended> {
        let now = system_now_ms();
        if now >= self.expires_at {
            return Err(lost("the pass ended"));
        }
        if self.answer_by.is_some_and(|by| now >= by) {
            return Err(lost("no answer"));
        }
        if now >= self.renew_at {
            door.ask_for_token()?;
            // Asks again if no pass comes.
            self.renew_at = now + REQUEST_TIMEOUT_MS + TOKEN_REQUEST_MS;
        }
        let queued: Vec<String> = self
            .queues
            .values_mut()
            .filter_map(|queue| queue.next_to_send(now, &mut self.queued_bytes).ok().flatten())
            .collect();
        for text in queued {
            self.send(text).await?;
        }
        let timers = self.queues.values().filter_map(PeerOutboundQueue::next_timer_ms);
        let wake = timers.chain(self.answer_by).chain([self.renew_at, self.expires_at]).min().unwrap_or(now);
        tokio::select! {
            received = self.socket.next() => match received {
                Some(Ok(Message::Text(text))) => self.receive(text, door)?,
                // Reading on answers a ping.
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                other => return Err(close_of(other)),
            },
            text = outbound.recv() => {
                let text = text.ok_or_else(|| lost("the session ended"))?;
                self.queue(text).await?;
            }
            token = door.tokens.recv() => {
                let token = token.ok_or_else(|| lost("the session ended"))?;
                if let Some(expires_at) = expiration(&token).filter(|at| *at > self.expires_at) {
                    write(&mut self.socket, &json!({ "v": 0, "t": "relay_refresh", "token": token })).await?;
                    self.renewing = Some(expires_at);
                    self.answer_by = Some(system_now_ms() + REQUEST_TIMEOUT_MS);
                }
            }
            _ = tokio::time::sleep(Duration::from_millis((wake - now).max(1).unsigned_abs())) => {}
        }
        Ok(())
    }

    async fn send(&mut self, text: String) -> Result<(), Ended> {
        self.socket.send(Message::Text(text)).await.map_err(|err| lost(err.to_string()))
    }

    async fn queue(&mut self, text: String) -> Result<(), Ended> {
        match self.confirms {
            None => Ok(()),
            Some(false) => self.send(text).await,
            Some(true) => {
                let frame: Value = serde_json::from_str(&text).unwrap_or_default();
                if let (Some(to), Some(id)) = (frame["cmd"]["to"].as_str(), frame["cmd"]["id"].as_str()) {
                    let queue = self.queues.entry(to.to_owned()).or_insert_with(PeerOutboundQueue::new);
                    queue.enqueue(id.to_owned(), text, system_now_ms(), &mut self.queued_bytes);
                }
                Ok(())
            }
        }
    }

    fn receive(&mut self, text: String, door: &Door) -> Result<(), Ended> {
        let message: Value = serde_json::from_str(&text).map_err(|_| lost("no JSON"))?;
        let kind = message["t"].as_str().unwrap_or_default();
        match kind {
            "direct_flow_ready" if self.confirms.is_none() => {
                self.confirms = Some(true);
                self.answer_by = None;
            }
            "error" if self.confirms.is_none() && message["code"] == "unsupported_on_relay" => {
                self.confirms = Some(false);
                self.answer_by = None;
            }
            "relay_refreshed" => {
                let until = self.renewing.take().filter(|until| message["exp"].as_i64() == Some(until / 1000));
                self.expires_at = until.ok_or_else(|| lost("another pass was confirmed"))?;
                self.answer_by = None;
                self.renew_at = renewal(self.expires_at);
            }
            "direct_presence" | "device_direct" | "error" | "forwarded" => {
                if kind == "direct_presence" && message["online"] == false {
                    if let Some(mut queue) = self.queues.remove(message["device"].as_str().unwrap_or_default()) {
                        queue.clear(&mut self.queued_bytes);
                    }
                }
                let now = system_now_ms();
                let bytes = &mut self.queued_bytes;
                if !self.queues.values_mut().any(|queue| queue.handle_reply(&message, now, bytes)) && kind != "forwarded" {
                    door.events.send(LiveRelayEvent::Message(text)).map_err(|_| lost("the session ended"))?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

fn renewal(expires_at: i64) -> i64 {
    let now = system_now_ms();
    now + ((expires_at - now) / 2).clamp(5_000, 60_000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{DeviceRole, build_command, create_device, ed25519_verify};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;

    const ACCOUNT: &str = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn pass(seconds: i64) -> String {
        let exp = system_now_ms() / 1000 + seconds;
        format!("e30.{}.c2ln", b64u(json!({ "exp": exp }).to_string().as_bytes()))
    }

    struct Setup {
        listener: TcpListener,
        relay: LiveRelay,
        events: mpsc::UnboundedReceiver<LiveRelayEvent>,
        origin: String,
        machine: DeviceIdentity,
        client: DeviceIdentity,
    }

    async fn setup() -> Setup {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("ws://{}", listener.local_addr().unwrap());
        let (machine, client) = (create_device(DeviceRole::Machine), create_device(DeviceRole::Client));
        let (tx, events) = mpsc::unbounded_channel();
        let relay = LiveRelay::start(origin.clone(), ACCOUNT.into(), machine.clone(), tx);
        Setup { listener, relay, events, origin, machine, client }
    }

    async fn soon<T>(what: impl std::future::Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(12), what).await.expect("in time")
    }

    type Peer = WebSocketStream<TcpStream>;

    async fn heard(peer: &mut Peer) -> Value {
        loop {
            if let Message::Text(text) = soon(peer.next()).await.unwrap().unwrap() {
                return serde_json::from_str(&text).unwrap();
            }
        }
    }

    async fn say(peer: &mut Peer, message: Value) {
        peer.send(Message::Text(message.to_string())).await.unwrap();
    }

    impl Setup {
        async fn event(&mut self) -> LiveRelayEvent {
            soon(self.events.recv()).await.unwrap()
        }

        async fn give_pass(&mut self, token: &str) {
            assert!(matches!(self.event().await, LiveRelayEvent::TokenWanted));
            self.relay.receive_token(&json!({ "token": token }));
        }

        /// Lets the machine in as the relay does.
        async fn connected(&mut self, seconds: i64) -> Peer {
            let token = pass(seconds);
            self.give_pass(&token).await;
            let (stream, _) = soon(self.listener.accept()).await.unwrap();
            let mut peer = tokio_tungstenite::accept_async(stream).await.unwrap();
            let device = self.machine.device.clone();
            assert_eq!(heard(&mut peer).await, json!({ "v": 0, "t": "hello", "mode": "device", "account": ACCOUNT, "device": device }));
            let nonce = b64u(&random_bytes::<32>());
            say(&mut peer, json!({ "v": 0, "t": "challenge", "relay": self.origin, "nonce": nonce, "at": 5 })).await;
            let auth = heard(&mut peer).await;
            assert_eq!((&auth["t"], &auth["token"]), (&json!("auth"), &json!(token)));
            let statement = canonical_bytes(&json!({
                "v": 0, "t": "relay_transport_auth", "relay": self.origin, "account": ACCOUNT, "device": device, "nonce": nonce, "at": 5,
            }))
            .unwrap();
            let sig = from_b64u_fixed::<64>(auth["sig"].as_str().unwrap()).unwrap();
            assert!(ed25519_verify(&self.machine.sign_public, &sha256_parts(&[&statement]), &sig));
            say(&mut peer, json!({ "v": 0, "t": "welcome" })).await;
            assert_eq!(heard(&mut peer).await, json!({ "v": 0, "t": "direct_flow", "version": 1 }));
            say(&mut peer, json!({ "v": 0, "t": "direct_flow_ready", "version": 1 })).await;
            // What comes after it shows that the machine is ready.
            let ready = json!({ "v": 0, "t": "direct_presence", "device": self.client.device, "online": true });
            say(&mut peer, ready.clone()).await;
            assert_eq!(self.message().await, ready);
            peer
        }

        async fn message(&mut self) -> Value {
            match self.event().await {
                LiveRelayEvent::Message(text) => serde_json::from_str(&text).unwrap(),
                LiveRelayEvent::TokenWanted => panic!("a message was expected"),
            }
        }

        fn frame(&self, n: u8) -> Value {
            let id = format!("pty_{}", b64u(&[n; 16]));
            let cmd = build_command(&self.machine, &self.client.device, &self.client.box_public, &id, &json!({ "n": n }), None, None);
            json!({ "v": 0, "t": "device_direct", "cmd": cmd.unwrap() })
        }
    }

    #[tokio::test]
    async fn carries_live_messages_both_ways_and_repeats_what_the_relay_had_no_room_for() {
        let mut s = setup().await;
        let mut peer = s.connected(100).await;
        let (first, second) = (s.frame(1), s.frame(2));
        s.relay.send(first.to_string());
        s.relay.send(second.to_string());
        assert_eq!(heard(&mut peer).await, first);
        say(&mut peer, json!({ "v": 0, "t": "error", "code": "busy", "id": first["cmd"]["id"], "retryAfterMs": 100 })).await;
        assert_eq!(heard(&mut peer).await, first);
        say(&mut peer, json!({ "v": 0, "t": "forwarded", "id": first["cmd"]["id"] })).await;
        assert_eq!(heard(&mut peer).await, second);

        let from_client = json!({ "v": 0, "t": "device_direct", "cmd": { "from": s.client.device } });
        say(&mut peer, from_client.clone()).await;
        assert_eq!(s.message().await, from_client);
    }

    #[tokio::test]
    async fn renews_its_pass_and_comes_back_with_a_new_one() {
        let mut s = setup().await;
        // Half of 11 seconds is above the shortest wait.
        let mut peer = s.connected(11).await;
        let renewed = pass(100);
        s.give_pass(&renewed).await;
        assert_eq!(heard(&mut peer).await, json!({ "v": 0, "t": "relay_refresh", "token": renewed }));
        say(&mut peer, json!({ "v": 0, "t": "relay_refreshed", "exp": expiration(&renewed).unwrap() / 1000 })).await;

        peer.close(Some(CloseFrame { code: RESTARTING.into(), reason: "going_away:250".into() })).await.unwrap();
        assert!(matches!(s.event().await, LiveRelayEvent::TokenWanted), "every connection asks for its own pass");
    }

    #[tokio::test]
    async fn stays_away_once_another_connection_of_the_machine_took_over() {
        let mut s = setup().await;
        let mut peer = s.connected(100).await;
        peer.close(Some(CloseFrame { code: REPLACED.into(), reason: "replaced".into() })).await.unwrap();
        assert!(soon(s.events.recv()).await.is_none());
    }
}
