//! Pairing this machine over the relay (protocol §11.8), as the device that joins an account.
//!
//! Counterpart of `packages/identity/src/{pairing,pair-code,pair-socket}.ts` and
//! `packages/crypto/src/{cpace,pair-channel}.ts`.

use curve25519_dalek::ristretto::{CompressedRistretto, RistrettoPoint};
use curve25519_dalek::scalar::Scalar;
use curve25519_dalek::traits::IsIdentity;
use futures_util::{SinkExt, StreamExt};
use rusqlite::Connection;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::fmt;
use std::future::Future;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::crypto::{
    b64u, base32_encode, canonical_bytes, from_b64u, hkdf_sha256, is_account_id, random_bytes, sha256_parts,
    xchacha20poly1305_open, xchacha20poly1305_seal, DeviceIdentity, DeviceRole,
};
use crate::identity_ext::{parse_checkpoint, verify_join_request, IdentityError, JoinRequest, ListCheckpoint};
use crate::upgrade::{is_relay_loopback, parse_relay_url, ParsedRelayUrl};

pub(crate) const PAIR_TTL_MS: i64 = 300_000;
const MAX_BYTES: usize = 65_536;
const MAX_MESSAGES: usize = 16;

/// The BIP-39 English list, shared with the clients.
const WORDS: &str = include_str!("../../../packages/identity/src/bip39-english.json");

#[derive(Debug)]
pub struct PairError {
    pub code: String,
    message: String,
}

impl PairError {
    pub(crate) fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }
}

impl fmt::Display for PairError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

impl std::error::Error for PairError {}

impl From<IdentityError> for PairError {
    fn from(err: IdentityError) -> Self {
        Self::new(err.code(), err.to_string())
    }
}

type Result<T> = std::result::Result<T, PairError>;

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64)
}

fn is_error_code(code: &str) -> bool {
    (1..=64).contains(&code.len()) && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

// ---- codes ----

#[derive(Clone)]
pub(crate) struct PairCode {
    pub(crate) rv: Vec<u8>,
    pub(crate) secret: Vec<u8>,
}

impl PairCode {
    pub(crate) fn qr() -> Self {
        Self { rv: random_bytes::<16>().to_vec(), secret: random_bytes::<32>().to_vec() }
    }

    /// Six words, and the code they stand for.
    pub(crate) fn words() -> (String, Self) {
        let words: Vec<String> = serde_json::from_str(WORDS).expect("the word list is JSON");
        let random = random_bytes::<12>();
        let picks: Vec<u64> = random.chunks(2).map(|b| u64::from(u16::from_be_bytes([b[0], b[1]]) & 2047)).collect();
        let text = picks.iter().map(|&i| words[i as usize].as_str()).collect::<Vec<_>>().join(" ");
        let secret = picks[2..].iter().fold(0, |value, &pick| value * 2048 + pick);
        // Four words carry 44 bits, in six bytes.
        let code = Self {
            rv: format!("w{}", picks[0] * 2048 + picks[1]).into_bytes(),
            secret: secret.to_be_bytes()[2..].to_vec(),
        };
        (text, code)
    }

    /// `XXXX-XXXX-XXXX-XXXX`, and the code it stands for.
    pub(crate) fn short() -> (String, Self) {
        let text = base32_encode(&random_bytes::<10>()).to_uppercase();
        let text = [&text[..4], &text[4..8], &text[8..12], &text[12..16]].join("-");
        let code = Self::parse_short(&text).expect("a new code is valid");
        (text, code)
    }

    pub(crate) fn parse_short(text: &str) -> Result<Self> {
        let grouped = text.len() == 19 && text.bytes().enumerate().all(|(i, b)| (i % 5 == 4) == (b == b'-'));
        let raw = text.to_ascii_lowercase().replace('-', "");
        let digits: Option<Vec<u64>> = raw
            .bytes()
            .map(|b| match b {
                b'a'..=b'z' => Some(u64::from(b - b'a')),
                b'2'..=b'7' => Some(u64::from(b - b'2') + 26),
                _ => None,
            })
            .collect();
        match digits {
            Some(digits) if digits.len() == 16 && (text.len() == 16 || grouped) => Ok(Self {
                rv: sha256_parts(&[b"bosun/pair-short-rv/v0:", raw[..4].as_bytes()])[..16].to_vec(),
                secret: digits[4..].iter().fold(0u64, |value, digit| (value << 5) | digit).to_be_bytes().to_vec(),
            }),
            _ => Err(PairError::invalid("invalid short pairing code")),
        }
    }

    /// The link in the QR code of `bosun login`. The secret is in the fragment, which browsers
    /// don't send to the server.
    pub(crate) fn machine_url(&self, relay: &ParsedRelayUrl, expires_at: i64) -> String {
        let mut url = format!(
            "{}/m/pair#v=1&p={}&s={}&x={}",
            relay.http_origin(), b64u(&self.rv), b64u(&self.secret), expires_at / 1000,
        );
        if relay.path != "/ws" {
            url += &format!("&r={}", percent_encode(&relay.endpoint()));
        }
        url
    }

    /// The `bosun://join` link in the QR code of `bosun join`.
    pub(crate) fn join_uri(&self, relay: &ParsedRelayUrl, expires_at: i64) -> String {
        format!(
            "bosun://join?v=0&r={}&p={}&s={}&x={}",
            percent_encode(&relay.endpoint()), b64u(&self.rv), b64u(&self.secret), expires_at / 1000,
        )
    }

    pub(crate) fn parse_machine_url(text: &str) -> Result<(ParsedRelayUrl, Self)> {
        let invalid = || PairError::invalid("invalid pairing link");
        let (address, fragment) = text.split_once('#').ok_or_else(invalid)?;
        let origin = address.strip_suffix("/m/pair").ok_or_else(invalid)?;
        let relay = relay_of_origin(origin)?;
        let mut fields = std::collections::HashMap::new();
        for pair in fragment.split('&') {
            let (name, value) = pair.split_once('=').ok_or_else(invalid)?;
            if !matches!(name, "v" | "p" | "s" | "x" | "r") || fields.insert(name, percent_decode(value).ok_or_else(invalid)?).is_some() {
                return Err(invalid());
            }
        }
        let field = |name: &str| fields.get(name).map(String::as_str).ok_or_else(invalid);
        let rv = from_b64u(field("p")?).map_err(|_| invalid())?;
        let secret = from_b64u(field("s")?).map_err(|_| invalid())?;
        let expires: i64 = field("x")?.parse().map_err(|_| invalid())?;
        if field("v")? != "1" || rv.len() != 16 || secret.len() != 32 {
            return Err(invalid());
        }
        if expires.saturating_mul(1000) <= now_ms() {
            return Err(PairError::new("expired", "the pairing code expired"));
        }
        let relay = match fields.get("r") {
            Some(url) => parse_relay_url(url)?,
            None => relay,
        };
        Ok((relay, Self { rv, secret }))
    }
}

/// `https://host` → `wss://host/ws`. Plain HTTP is accepted only for this machine.
fn relay_of_origin(origin: &str) -> Result<ParsedRelayUrl> {
    let socket = match origin.split_once("://") {
        Some(("https", host)) if !host.contains('/') => format!("wss://{host}"),
        Some(("http", host)) if !host.contains('/') => format!("ws://{host}"),
        _ => return Err(PairError::invalid("invalid relay address")),
    };
    Ok(parse_relay_url(&socket)?)
}

/// The relay from `--relay`, the environment or the settings. A web address works too.
pub(crate) fn parse_relay(text: &str) -> Result<ParsedRelayUrl> {
    if text.starts_with("http://") || text.starts_with("https://") {
        return relay_of_origin(text.strip_suffix('/').unwrap_or(text));
    }
    Ok(parse_relay_url(text)?)
}

fn percent_encode(text: &str) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out += &format!("%{b:02X}");
        }
    }
    out
}

fn percent_decode(text: &str) -> Option<String> {
    let mut out = Vec::new();
    let mut bytes = text.bytes();
    while let Some(b) = bytes.next() {
        out.push(match b {
            b'%' => {
                let digits = [bytes.next()?, bytes.next()?];
                u8::from_str_radix(std::str::from_utf8(&digits).ok()?, 16).ok()?
            }
            b'+' => b' ',
            _ => b,
        });
    }
    String::from_utf8(out).ok()
}

/// A canonical 16-byte rendezvous id, as in `--invite`.
pub(crate) fn parse_locator(text: &str) -> Option<Vec<u8>> {
    let rv = from_b64u(text).ok()?;
    (rv.len() == 16 && b64u(&rv) == text).then_some(rv)
}

// ---- CPace (draft-irtf-cfrg-cpace-21, CPACE-RISTR255-SHA512) ----

const DSI: &[u8] = b"CPaceRistretto255";
const DSI_ISK: &[u8] = b"CPaceRistretto255_ISK";

fn length_values(fields: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for field in fields {
        let mut length = field.len();
        while length >= 128 {
            out.push((length % 128) as u8 + 128);
            length /= 128;
        }
        out.push(length as u8);
        out.extend_from_slice(field);
    }
    out
}

fn cpace_generator(prs: &[u8], ci: &[u8], sid: &[u8]) -> RistrettoPoint {
    // The first hash block holds the password alone.
    let used = length_values(&[DSI, prs]).len();
    let padding = vec![0; 127usize.saturating_sub(used)];
    let hash: [u8; 64] = Sha512::digest(length_values(&[DSI, prs, &padding, ci, sid])).into();
    RistrettoPoint::from_uniform_bytes(&hash)
}

struct CPace {
    scalar: Scalar,
    share: [u8; 32],
    sid: [u8; 16],
}

impl CPace {
    fn start(prs: &[u8], ci: &[u8], sid: [u8; 16]) -> Self {
        let mut bytes = random_bytes::<32>();
        bytes[31] &= 15;
        Self::with_scalar(Scalar::from_bytes_mod_order(bytes), prs, ci, sid)
    }

    fn with_scalar(scalar: Scalar, prs: &[u8], ci: &[u8], sid: [u8; 16]) -> Self {
        let share = (cpace_generator(prs, ci, &sid) * scalar).compress().to_bytes();
        Self { scalar, share, sid }
    }

    /// The key shared with the joiner, on the sponsor's side.
    fn finish_as_sponsor(self, joiner: &[u8]) -> Result<[u8; 64]> {
        let shared = self.shared_point(joiner)?;
        Ok(Sha512::digest(length_values(&[DSI_ISK, &self.sid, &shared, joiner, b"", &self.share, b""])).into())
    }

    /// The key shared with the sponsor. The joiner is always the initiator.
    fn finish(self, peer: &[u8], own_data: &[u8], peer_data: &[u8]) -> Result<[u8; 64]> {
        let shared = self.shared_point(peer)?;
        Ok(Sha512::digest(length_values(&[DSI_ISK, &self.sid, &shared, &self.share, own_data, peer, peer_data])).into())
    }

    fn shared_point(&self, peer: &[u8]) -> Result<[u8; 32]> {
        let point = CompressedRistretto::from_slice(peer)
            .ok()
            .and_then(|share| share.decompress())
            .filter(|point| !point.is_identity())
            .ok_or_else(|| PairError::new("bad_share", "invalid CPace share"))?;
        Ok((point * self.scalar).compress().to_bytes())
    }
}

fn session_id(rv: &[u8]) -> [u8; 16] {
    let hash = Sha512::new().chain_update(b"bosun/pair-sid/v0").chain_update(rv).finalize();
    hash[..16].try_into().expect("16 bytes")
}

/// Encrypted messages in order, with a key and a counter for each direction.
struct Channel {
    send_key: [u8; 32],
    receive_key: [u8; 32],
    sent: u64,
    received: u64,
}

const CHANNEL_AAD: &[u8] = b"bosun/pair-msg/v0";

fn nonce(counter: u64) -> [u8; 24] {
    let mut nonce = [0; 24];
    nonce[16..].copy_from_slice(&counter.to_be_bytes());
    nonce
}

fn derive<const N: usize>(isk: &[u8], salt: &[u8], info: &[u8]) -> [u8; N] {
    hkdf_sha256(isk, salt, info, N).ok().and_then(|key| key.try_into().ok()).expect("HKDF length is valid")
}

impl Channel {
    fn joiner(isk: &[u8]) -> Self {
        Self {
            send_key: derive(isk, b"bosun/pair/v0", b"joiner-to-sponsor"),
            receive_key: derive(isk, b"bosun/pair/v0", b"sponsor-to-joiner"),
            sent: 0,
            received: 0,
        }
    }

    fn sponsor(isk: &[u8]) -> Self {
        let joiner = Self::joiner(isk);
        Self { send_key: joiner.receive_key, receive_key: joiner.send_key, ..joiner }
    }

    fn seal(&mut self, plain: &[u8]) -> Result<Vec<u8>> {
        let sealed = xchacha20poly1305_seal(&self.send_key, &nonce(self.sent), plain, CHANNEL_AAD)
            .map_err(|_| PairError::new("pair_auth", "could not encrypt the pairing message"))?;
        self.sent += 1;
        Ok(sealed)
    }

    fn open(&mut self, sealed: &[u8]) -> Result<Vec<u8>> {
        let plain = xchacha20poly1305_open(&self.receive_key, &nonce(self.received), sealed, CHANNEL_AAD)
            .map_err(|_| PairError::new("pair_auth", "the pairing message did not authenticate"))?;
        self.received += 1;
        Ok(plain)
    }
}

fn sas_of(isk: &[u8]) -> String {
    let bytes: [u8; 4] = derive(isk, b"bosun/pair-sas/v0", b"sas");
    format!("{:06}", u32::from_be_bytes(bytes) % 1_000_000)
}

// ---- relay ----

/// One side of a rendezvous room on the relay.
pub(crate) struct Room {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    rv: String,
    pub(crate) expires_at: i64,
    /// 1 when both sides show the check digits on one screen only.
    proto: u8,
    linked: bool,
    sent: usize,
    received: usize,
}

impl Room {
    pub(crate) async fn open(relay: &ParsedRelayUrl, rv: &[u8], proto: u8) -> Result<Self> {
        Self::enter(relay, "pair_open", rv, proto).await
    }

    pub(crate) async fn join(relay: &ParsedRelayUrl, rv: &[u8], proto: u8) -> Result<Self> {
        Self::enter(relay, "pair_join", rv, proto).await
    }

    async fn enter(relay: &ParsedRelayUrl, action: &str, rv: &[u8], proto: u8) -> Result<Self> {
        match Self::enter_with(relay, action, rv, proto).await {
            // An older relay refuses the unknown field before it uses up the room.
            Err(err) if proto == 1 && err.code == "invalid" => Self::enter_with(relay, action, rv, 0).await,
            entered => entered,
        }
    }

    async fn enter_with(relay: &ParsedRelayUrl, action: &str, rv: &[u8], proto: u8) -> Result<Self> {
        let connecting = tokio_tungstenite::connect_async(relay.endpoint());
        let (ws, _) = tokio::time::timeout(Duration::from_secs(20), connecting)
            .await
            .map_err(|_| PairError::new("timeout", format!("{} did not answer", relay.origin())))?
            .map_err(|err| PairError::new("unreachable", format!("could not connect to {}: {err}", relay.origin())))?;
        let mut room = Self {
            ws,
            rv: b64u(rv),
            expires_at: now_ms() + PAIR_TTL_MS,
            proto: 0,
            linked: action == "pair_join",
            sent: 0,
            received: 0,
        };
        room.send_frame(json!({ "v": 0, "t": "hello", "mode": "pair" })).await?;
        let mut frame = json!({ "v": 0, "t": action, "rv": room.rv });
        if proto == 1 {
            frame["proto"] = json!(1);
        }
        room.send_frame(frame).await?;
        if room.linked {
            let peer = room.expect_frame("pair_peer").await?;
            room.proto = if proto == 1 && peer["proto"] == 1 { 1 } else { 0 };
        } else {
            let opened = room.expect_frame("pair_opened").await?;
            let expires_at = opened["expiresAt"].as_i64().ok_or_else(|| PairError::invalid("the pairing room has no expiry"))?;
            room.expires_at = room.expires_at.min(expires_at);
            room.proto = proto;
        }
        Ok(room)
    }

    pub(crate) async fn wait_for_peer(&mut self) -> Result<()> {
        if !self.linked {
            let peer = self.expect_frame("pair_peer").await?;
            self.proto = if self.proto == 1 && peer["proto"] == 1 { 1 } else { 0 };
            self.linked = true;
        }
        Ok(())
    }

    async fn send_frame(&mut self, frame: Value) -> Result<()> {
        self.ws.send(Message::Text(frame.to_string())).await.map_err(|_| closed())
    }

    /// Dropping the future loses no message.
    async fn expect_frame(&mut self, kind: &str) -> Result<Value> {
        loop {
            let text = match self.ws.next().await {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => return Err(closed()),
            };
            let frame: Value = serde_json::from_str(&text).map_err(|_| PairError::invalid("invalid answer from the relay"))?;
            match frame["t"].as_str() {
                Some("welcome") => {}
                Some("error" | "rejected") => {
                    let code = frame["code"].as_str().filter(|code| is_error_code(code)).unwrap_or("rejected");
                    return Err(match code {
                        "rv_busy" => PairError::new(code, "the invitation was used already or has expired"),
                        _ => PairError::new(code, "the relay refused the pairing"),
                    });
                }
                Some(t) if t == kind && frame["rv"] == self.rv.as_str() => return Ok(frame),
                _ => return Err(PairError::invalid("unexpected answer from the relay")),
            }
        }
    }

    async fn send(&mut self, data: &[u8]) -> Result<()> {
        self.sent += 1;
        if data.len() > MAX_BYTES || self.sent > MAX_MESSAGES {
            return Err(PairError::new("pair_limit", "too many pairing messages"));
        }
        self.send_frame(json!({ "v": 0, "t": "pair_msg", "rv": self.rv, "data": b64u(data) })).await
    }

    async fn receive(&mut self) -> Result<Vec<u8>> {
        let frame = self.expect_frame("pair_msg").await?;
        self.received += 1;
        let data = frame["data"].as_str().unwrap_or_default();
        if data.len() > MAX_BYTES * 4 / 3 + 4 || self.received > MAX_MESSAGES {
            return Err(PairError::new("pair_limit", "too many pairing messages"));
        }
        from_b64u(data).map_err(|_| PairError::invalid("invalid pairing message"))
    }

    pub(crate) async fn close(mut self) {
        let _ = self.send_frame(json!({ "v": 0, "t": "pair_close", "rv": self.rv })).await;
        let _ = self.ws.close(None).await;
    }
}

fn closed() -> PairError {
    PairError::new("pair_closed", "the pairing connection closed")
}

// ---- joining ----

pub(crate) enum PairMode {
    /// A QR code, words or a short code carries the secret.
    Code(PairCode),
    /// The user signed in on this machine and approves it on a device that is in the account.
    SignIn { rv: Vec<u8>, account: String },
    /// The user created an invitation on a device that is in the account.
    Invite { rv: Vec<u8> },
}

impl PairMode {
    fn rv(&self) -> &[u8] {
        match self {
            Self::Code(code) => &code.rv,
            Self::SignIn { rv, .. } | Self::Invite { rv } => rv,
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Self::Code(_) => "code",
            Self::SignIn { .. } => "sas",
            Self::Invite { .. } => "sponsor_invite",
        }
    }

    fn secret(&self) -> &[u8] {
        match self {
            Self::Code(code) => &code.secret,
            _ => &[],
        }
    }
}

/// What the person has to answer or see while the machine joins.
pub(crate) trait JoinPrompts {
    /// Both screens show the digits: does this one match the other?
    fn compare(&mut self, digits: &str) -> impl Future<Output = bool> + Send;
    /// Only this screen shows the digits, and the person picks them on the other device.
    fn show(&mut self, digits: &str);
    fn confirm_account(&mut self, account: &str, relay: &str, hint: Option<&str>) -> impl Future<Output = bool> + Send;
}

pub(crate) struct Joiner<'a, P> {
    pub(crate) relay: &'a ParsedRelayUrl,
    pub(crate) device: &'a DeviceIdentity,
    pub(crate) name: &'a str,
    pub(crate) prompts: P,
}

/// The account's answer: this machine is in its device list at `checkpoint`.
pub(crate) struct Joined {
    pub(crate) account: String,
    pub(crate) checkpoint: ListCheckpoint,
}

/// The names that the TypeScript daemon reports.
pub(crate) const PLATFORM: &str = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };

struct Talk<'a> {
    room: &'a mut Room,
    channel: Option<Channel>,
}

impl Talk<'_> {
    async fn send(&mut self, message: Value) -> Result<()> {
        let plain = canonical_bytes(&message).map_err(|err| PairError::invalid(err.to_string()))?;
        let sealed = self.channel.as_mut().ok_or_else(closed)?.seal(&plain)?;
        self.room.send(&sealed).await
    }

    async fn expect(&mut self, kind: &str) -> Result<Value> {
        let sealed = self.room.receive().await?;
        let plain = self.channel.as_mut().ok_or_else(closed)?.open(&sealed)?;
        let message: Value = serde_json::from_slice(&plain).map_err(|_| PairError::invalid("invalid pairing message"))?;
        if message["t"] == "pair_abort" {
            self.channel = None;
            let reason = message["reason"].as_str().filter(|code| is_error_code(code)).unwrap_or("failed");
            return Err(PairError::new(reason, "the other device stopped the pairing"));
        }
        if message["t"] != kind {
            return Err(PairError::invalid("unexpected pairing message"));
        }
        Ok(message)
    }

    /// Waits for the person, and stops when the other device does.
    async fn ask(&mut self, answer: impl Future<Output = bool>) -> Result<()> {
        let agreed = tokio::select! {
            agreed = answer => agreed,
            stopped = self.expect("pair_abort") => return Err(stopped.err().unwrap_or_else(closed)),
        };
        if agreed { Ok(()) } else { Err(PairError::new("declined", "pairing declined")) }
    }
}

impl<P: JoinPrompts> Joiner<'_, P> {
    /// Runs the pairing and closes the room.
    pub(crate) async fn run(&mut self, mut room: Room, mode: &PairMode, home: &Path, request: impl Fn(&str) -> JoinRequest) -> Result<Joined> {
        let remaining = Duration::from_millis((room.expires_at - now_ms()).clamp(0, PAIR_TTL_MS) as u64);
        let mut talk = Talk { room: &mut room, channel: None };
        let result = match tokio::time::timeout(remaining, self.join(&mut talk, mode, home, request)).await {
            Ok(result) => result,
            Err(_) => Err(PairError::new("expired", "the pairing code expired")),
        };
        if let Err(ref err) = result {
            if talk.channel.is_some() {
                let reason = if is_error_code(&err.code) { &err.code } else { "failed" };
                let _ = talk.send(json!({ "t": "pair_abort", "reason": reason })).await;
            }
        }
        room.close().await;
        result
    }

    async fn join(&mut self, talk: &mut Talk<'_>, mode: &PairMode, home: &Path, request: impl Fn(&str) -> JoinRequest) -> Result<Joined> {
        self.claim(mode, home)?;
        talk.room.wait_for_peer().await?;
        let proto = talk.room.proto;
        let isk = self.handshake(talk.room, mode).await?;
        talk.channel = Some(Channel::joiner(&isk));

        let offer = if matches!(mode, PairMode::Code(_)) {
            talk.expect("pair_offer").await?
        } else {
            let digits = sas_of(&isk);
            if proto == 1 {
                talk.send(json!({
                    "t": "join_preview", "device": self.device.device, "role": "machine", "name": self.name, "platform": PLATFORM,
                })).await?;
                self.prompts.show(&digits);
                talk.expect("pair_offer").await?
            } else {
                // The offer can arrive before the person has compared the digits here.
                let mut compare = std::pin::pin!(self.prompts.compare(&digits));
                let early = tokio::select! {
                    agreed = &mut compare => {
                        if !agreed {
                            return Err(PairError::new("declined", "pairing declined"));
                        }
                        None
                    }
                    offer = talk.expect("pair_offer") => Some(offer?),
                };
                match early {
                    Some(offer) => {
                        talk.ask(compare).await?;
                        offer
                    }
                    None => talk.expect("pair_offer").await?,
                }
            }
        };

        let account = offer["account"].as_str().filter(|id| is_account_id(id)).ok_or_else(|| PairError::invalid("invalid account id"))?;
        let offered = checkpoint(&offer, account)?;
        if parse_relay_url(offer["relay"].as_str().unwrap_or_default())?.origin() != self.relay.origin() {
            return Err(PairError::invalid("the other device uses a different relay"));
        }
        if matches!(mode, PairMode::SignIn { account: signed_in, .. } if signed_in != account) {
            return Err(PairError::new("wrong_account", "the other device is in a different account"));
        }
        if matches!(mode, PairMode::Invite { .. }) || (proto == 1 && matches!(mode, PairMode::SignIn { .. })) {
            let hint = offer["accountHint"].as_str().filter(|hint| is_display_name(hint, 128));
            talk.ask(self.prompts.confirm_account(account, &self.relay.origin(), hint)).await?;
        }
        let mut join = serde_json::to_value(request(account)).map_err(|err| PairError::invalid(err.to_string()))?;
        join["t"] = json!("join_request");
        join["account"] = json!(account);
        join["name"] = json!(self.name);
        join["platform"] = json!(PLATFORM);
        talk.send(join).await?;

        let done = talk.expect("pair_done").await?;
        if done["account"] != account {
            return Err(PairError::new("wrong_account", "the other device changed accounts"));
        }
        let added = checkpoint(&done, account)?;
        if added.seq < offered.seq {
            return Err(PairError::new("rollback", "the device list went backwards"));
        }
        talk.channel = None;
        Ok(Joined { account: account.to_owned(), checkpoint: added })
    }

    async fn handshake(&self, room: &mut Room, mode: &PairMode) -> Result<[u8; 64]> {
        let cpace = CPace::start(mode.secret(), &self.context(mode, room.proto)?, session_id(mode.rv()));
        let share = cpace.share;
        if let PairMode::Code(_) = mode {
            room.send(&share).await?;
            return cpace.finish(&room.receive().await?, b"", b"");
        }
        // The commitment keeps the other side from choosing a share that gives chosen digits.
        room.send(&share_commitment(&share)).await?;
        let peer = room.receive().await?;
        let isk = cpace.finish(&peer, b"", b"")?;
        room.send(&share).await?;
        Ok(isk)
    }

    fn context(&self, mode: &PairMode, proto: u8) -> Result<Vec<u8>> {
        let (account, joiner) = match mode {
            PairMode::SignIn { account, .. } => (Some(account), Some(&self.device.device)),
            _ => (None, None),
        };
        pair_context(mode.name(), self.relay, mode.rv(), account.map(String::as_str), joiner.map(String::as_str), proto)
    }

    /// An invitation gets one attempt, also after a restart, so nobody can guess at it repeatedly.
    fn claim(&self, mode: &PairMode, home: &Path) -> Result<()> {
        let salt = if mode.secret().len() == 32 { &[] } else { mode.secret() };
        let context = canonical_bytes(&json!({
            "v": 0, "t": "pair_invitation", "role": "joiner", "mode": mode.name(),
            "relay": self.relay.origin(), "rv": b64u(mode.rv()),
        }))
        .map_err(|err| PairError::invalid(err.to_string()))?;
        let id: [u8; 32] = derive(&self.device.sign_seed, salt, &context);
        let claim = || -> rusqlite::Result<usize> {
            let db = Connection::open(home.join("local-relay.db"))?;
            db.busy_timeout(Duration::from_secs(5))?;
            db.execute("CREATE TABLE IF NOT EXISTS pair_invitations (id TEXT PRIMARY KEY)", [])?;
            db.execute("INSERT INTO pair_invitations (id) VALUES (?1) ON CONFLICT DO NOTHING", [b64u(&id)])
        };
        match claim() {
            Ok(1) => Ok(()),
            Ok(_) => Err(PairError::new("rv_busy", "this invitation was used already")),
            Err(err) => Err(PairError::new("storage", format!("could not record the invitation: {err}"))),
        }
    }
}

fn share_commitment(share: &[u8]) -> [u8; 32] {
    sha256_parts(&[b"bosun/pair-commit/v0", share])
}

fn pair_context(
    mode: &str,
    relay: &ParsedRelayUrl,
    rv: &[u8],
    account: Option<&str>,
    joiner: Option<&str>,
    proto: u8,
) -> Result<Vec<u8>> {
    let mut context = json!({
        "v": 0, "t": "pair_ci", "mode": mode, "relay": relay.origin(), "rv": b64u(rv),
        "account": account, "joiner": joiner,
    });
    if proto == 1 {
        context["proto"] = json!(1);
    }
    canonical_bytes(&context).map_err(|err| PairError::invalid(err.to_string()))
}

// ---- sponsoring ----

/// A device that signed in to the account and announced itself in the room `rv`.
pub(crate) struct Announced {
    pub(crate) rv: Vec<u8>,
    pub(crate) account: String,
    pub(crate) device: String,
    pub(crate) role: DeviceRole,
}

/// The account's side of a sign-in: the key exchange that the joiner runs, without anybody to ask.
/// The joiner has shown the account service its sign-in, and the exchange is bound to the account,
/// the room and the device id that the service announced.
pub(crate) struct Sponsor {
    room: Room,
    channel: Channel,
    joining: Announced,
}

impl Sponsor {
    pub(crate) async fn enter(relay: &ParsedRelayUrl, joining: Announced) -> Result<Self> {
        let mut room = Room::join(relay, &joining.rv, 1).await?;
        let context = pair_context("sas", relay, &joining.rv, Some(&joining.account), Some(&joining.device), room.proto)?;
        let cpace = CPace::start(b"", &context, session_id(&joining.rv));
        let commitment = room.receive().await?;
        room.send(&cpace.share).await?;
        let share = room.receive().await?;
        if commitment != share_commitment(&share) {
            return Err(PairError::new("bad_share", "the pairing share does not match its commitment"));
        }
        let channel = Channel::sponsor(&cpace.finish_as_sponsor(&share)?);
        let mut sponsor = Self { room, channel, joining };
        if sponsor.room.proto == 1 {
            let preview = sponsor.expect("join_preview").await?;
            sponsor.check_joiner(&preview).await?;
        }
        Ok(sponsor)
    }

    /// Tells the joiner which account this is, and returns its signed request to join that account.
    pub(crate) async fn offer(&mut self, checkpoint: &ListCheckpoint, relay: &ParsedRelayUrl) -> Result<JoinRequest> {
        let account = self.joining.account.clone();
        self.send(json!({ "t": "pair_offer", "account": account, "ckpt": checkpoint, "relay": relay.endpoint() })).await?;
        let request = self.expect("join_request").await?;
        self.check_joiner(&request).await?;
        if request["account"] != account.as_str() {
            return self.refuse("wrong_account").await;
        }
        let text = |field: &str| request[field].as_str().unwrap_or_default().to_owned();
        let request = JoinRequest {
            device: text("device"), role: self.joining.role, sign: text("sign"), box_key: text("box"), proof: text("proof"),
        };
        if verify_join_request(&account, &request).is_err() {
            return self.refuse("bad_proof").await;
        }
        Ok(request)
    }

    pub(crate) async fn done(&mut self, checkpoint: &ListCheckpoint) -> Result<()> {
        self.send(json!({ "t": "pair_done", "account": self.joining.account, "ckpt": checkpoint })).await
    }

    pub(crate) async fn abort(mut self, reason: &str) {
        let reason = if is_error_code(reason) { reason } else { "failed" };
        let _ = self.send(json!({ "t": "pair_abort", "reason": reason })).await;
        self.room.close().await;
    }

    pub(crate) async fn close(self) {
        self.room.close().await;
    }

    /// Both messages name the joiner, and only the announced device gets the account's keys.
    async fn check_joiner(&mut self, message: &Value) -> Result<()> {
        if message["device"] != self.joining.device.as_str() || message["role"] != json!(self.joining.role) {
            return self.refuse("wrong_device").await;
        }
        Ok(())
    }

    async fn refuse<T>(&mut self, code: &str) -> Result<T> {
        let _ = self.send(json!({ "t": "pair_abort", "reason": code })).await;
        Err(PairError::new(code, "the joining device did not prove who it is"))
    }

    async fn send(&mut self, message: Value) -> Result<()> {
        let plain = canonical_bytes(&message).map_err(|err| PairError::invalid(err.to_string()))?;
        let sealed = self.channel.seal(&plain)?;
        self.room.send(&sealed).await
    }

    async fn expect(&mut self, kind: &str) -> Result<Value> {
        let plain = self.channel.open(&self.room.receive().await?)?;
        let message: Value = serde_json::from_slice(&plain).map_err(|_| PairError::invalid("invalid pairing message"))?;
        match message["t"].as_str() {
            Some(t) if t == kind => Ok(message),
            Some("pair_abort") => Err(PairError::new("declined", "the joining device stopped")),
            _ => Err(PairError::invalid("unexpected pairing message")),
        }
    }
}

fn checkpoint(message: &Value, account: &str) -> Result<ListCheckpoint> {
    let checkpoint = parse_checkpoint(&message["ckpt"])?;
    if checkpoint.account != account {
        return Err(PairError::new("wrong_account", "the checkpoint is for another account"));
    }
    Ok(checkpoint)
}

/// No control characters or text direction marks, which could change what the prompt says.
pub(crate) fn is_display_name(text: &str, max: usize) -> bool {
    let unsafe_char = |c: char| {
        c.is_control() || matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    !text.is_empty() && text.encode_utf16().count() <= max && !text.contains(unsafe_char)
}

pub(crate) fn is_loopback(relay: &ParsedRelayUrl) -> bool {
    is_relay_loopback(&relay.host)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(text: &str) -> Vec<u8> {
        (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
    }

    // draft-irtf-cfrg-cpace-21, Appendix B.3.
    #[test]
    fn cpace_matches_the_published_vectors() {
        let ci = hex("0b415f696e69746961746f720b425f726573706f6e646572");
        let sid: [u8; 16] = hex("7e4b4791d6a8ef019b936c79fb7f2c57").try_into().unwrap();
        assert_eq!(
            cpace_generator(b"Password", &ci, &sid).compress().as_bytes().to_vec(),
            hex("222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56"),
        );
        let scalar = hex("da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08").try_into().unwrap();
        let joiner = CPace::with_scalar(Scalar::from_bytes_mod_order(scalar), b"Password", &ci, sid);
        assert_eq!(joiner.share.to_vec(), hex("d6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157"));
        let peer = hex("3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258");
        assert_eq!(
            joiner.finish(&peer, b"ADa", b"ADb").unwrap().to_vec(),
            hex("b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447"),
        );
        for bad in [[0; 32], [255; 32]] {
            assert!(CPace::start(b"Password", b"context", sid).finish(&bad, b"", b"").is_err());
        }
    }

    // The vectors of packages/crypto/src/cpace.test.ts.
    #[test]
    fn the_channel_matches_the_client_vectors() {
        let isk = [17; 64];
        let mut channel = Channel::joiner(&isk);
        assert_eq!(channel.seal(b"pair message").unwrap(), hex("116536e03da7b949db69834b680d5a0e145b8ec99eaaaf84fd004b0b"));
        assert_eq!(channel.seal(b"pair message").unwrap(), hex("63739667c88fbc67cffdd1f5105db0804f6be88a27935fa1c033b0a5"));
        let answer = hex("2a450dbb8c13533d527e15b8c039964f18f707c85964d2273904d858");
        assert_eq!(channel.open(&answer).unwrap(), b"pair message");
        assert!(channel.open(&answer).is_err());
        assert_eq!(sas_of(&isk), "122990");
        assert_eq!(session_id(b"w4194303").to_vec(), hex("b3cf1a0ffcb1cefc56b852ae83c62a67"));
    }

    #[test]
    fn relays_are_encrypted_or_on_this_machine() {
        assert_eq!(parse_relay("wss://relay.bosun.test").unwrap().endpoint(), "wss://relay.bosun.test/ws");
        assert_eq!(parse_relay("http://127.0.0.1:8787").unwrap().endpoint(), "ws://127.0.0.1:8787/ws");
        assert_eq!(parse_relay("https://relay.bosun.test/").unwrap().endpoint(), "wss://relay.bosun.test/ws");
        for bad in ["http://relay.bosun.test", "ws://relay.bosun.test", "https://relay.bosun.test/admin", "relay"] {
            assert!(parse_relay(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_login_link_round_trips() {
        let relay = parse_relay("wss://relay.bosun.test").unwrap();
        let code = PairCode::qr();
        let url = code.machine_url(&relay, now_ms() + 60_000);
        assert!(url.starts_with("https://relay.bosun.test/m/pair#v=1&p="));
        let (parsed_relay, parsed) = PairCode::parse_machine_url(&url).unwrap();
        assert_eq!((parsed_relay, &parsed.rv, &parsed.secret), (relay.clone(), &code.rv, &code.secret));
        assert_eq!(PairCode::parse_machine_url(&code.machine_url(&relay, now_ms() - 1000)).err().unwrap().code, "expired");
        let (text, short) = PairCode::short();
        assert_eq!(PairCode::parse_short(&text.replace('-', "")).unwrap().secret, short.secret);
        assert!(PairCode::parse_short("AAAA-AAAA-AAAA-AAA1").is_err());
        assert!(parse_locator("AAAAAAAAAAAAAAAAAAAAAB").is_none());
    }

    #[test]
    fn display_names_cannot_rewrite_the_prompt() {
        assert!(is_display_name("k***@example.test", 128));
        for bad in ["", "a\u{1b}[2J", "a\u{202e}b"] {
            assert!(!is_display_name(bad, 128));
        }
    }
}
