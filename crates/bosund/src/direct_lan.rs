//! Private LAN & Tailscale direct WebSocket transport (`direct_lan`).
//!
//! Wire- and security-compatible with:
//! - `packages/protocol/src/direct-flow.ts`
//! - `packages/crypto/src/relay-access.ts`
//! - `packages/identity/src/live-relay.ts` (`directRelayOffer`)
//! - `apps/bosund/src/direct-network.ts`
//! - `apps/bosund/src/direct-certificate.ts`
//! - `apps/bosund/src/direct-listener.ts`
//! - `apps/bosund/src/direct-lan.ts`

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use chrono::{NaiveDate, Utc};
use futures_util::{SinkExt, StreamExt};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, PrivateSec1KeyDer};
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Cursor, Read as _, Write as _};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, warn};

use crate::crypto::{
    b64u, canonical_bytes, device_id_of, ed25519_sign, ed25519_verify, from_b64u, from_b64u_fixed,
    is_account_id, is_device_id, random_bytes, sha256_parts, DeviceIdentity, DeviceRole,
};
use crate::identity_ext::{
    is_direct_id, is_terminal_envelope_id, parse_command_envelope, DeviceList, IdentityError,
    MAX_DIRECT_BYTES, MAX_SAFE_INTEGER,
};
use crate::protocol::PROTOCOL_VERSION;

// ---------------------------------------------------------------------------
// Constants & Public Types
// ---------------------------------------------------------------------------

pub const DIRECT_FLOW_VERSION: u64 = 1;
const RELAY_TRANSPORT_VERSION: u64 = 1;

const JWT_ALGORITHM: &str = "Ed25519";
const JWT_TOKEN_TYPE: &str = "bosun-relay-access+jwt";
const MAX_TOKEN_BYTES: usize = 2048;
const JWT_SIG_B64_LEN: usize = 86; // 64 bytes unpadded base64url
const MAX_SAFE_INTEGER_I64: i64 = MAX_SAFE_INTEGER as i64;

const SOCKET_LIMIT: usize = 64;
const PENDING_LIMIT: usize = 32;
const HELLO_MS: u64 = 5_000;
const AUTH_MS: u64 = 10_000;
const MAX_HTTP_HEADER_BYTES: usize = 4096;
const MAX_PEER_FRAMES: usize = 32;
const MAX_PEER_BYTES: usize = 64 * 1024;
const MAX_TOTAL_QUEUE_BYTES: usize = 1024 * 1024;
const OUTBOUND_RETRY_WINDOW_MS: i64 = 5_000;

const INTERVAL_MS: i64 = 30_000;
const KEY_STALENESS_MS: i64 = 60_000;
const CERTIFICATE_RENEWAL_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
const MAX_CERT_FILE_BYTES: u64 = 8192;

const CURRENT_CERT_FILE: &str = "tls.pem";
const STAGED_CERT_FILE: &str = "tls-next.pem";

const TAILSCALE_BINARIES: &[&str] = &[
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/bin/tailscale",
    "/usr/local/bin/tailscale",
];

const OPENSSL_BINARIES: &[&str] = &[
    "/usr/bin/openssl",
    "/opt/homebrew/bin/openssl",
    "/usr/local/bin/openssl",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectLanEndpoint {
    pub origin: String,
    pub spki_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectLanInventory {
    pub v: u64,
    pub enabled: bool,
    pub endpoints: Vec<DirectLanEndpoint>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectAuthority {
    pub issuer: String,
    pub audience: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectAddress {
    pub host: String,
    pub address: String,
    pub name: String,
    pub index: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayAccessClaims {
    pub iss: String,
    pub aud: String,
    pub account: String,
    pub device: String,
    pub role: String,
    pub pub_b64: String,
    pub iat: i64,
    pub exp: i64,
    pub kid: String,
    pub public_key: [u8; 32],
}

#[derive(Debug, Clone)]
pub enum DirectLanEvent {
    PublishDiscovery { force: bool },
    RequestRelayKeys,
    InboundDirect {
        peer_device: String,
        raw: String,
        value: serde_json::Value,
    },
    RouteClosed {
        peer_device: String,
        lost: bool,
    },
}

#[derive(Debug, Error)]
pub enum DirectLanError {
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("TLS error: {0}")]
    Tls(String),
    #[error("certificate error: {0}")]
    Certificate(String),
}

// ---------------------------------------------------------------------------
// Private Address & URL Origin Validation
// ---------------------------------------------------------------------------

fn parse_strict_ipv4(address: &str) -> Option<[u8; 4]> {
    let mut parts = address.split('.');
    let mut octets = [0u8; 4];
    for slot in &mut octets {
        let field = parts.next()?;
        if field.is_empty() || field.len() > 3 {
            return None;
        }
        let bytes = field.as_bytes();
        if bytes.len() > 1 && bytes[0] == b'0' {
            return None;
        }
        if !bytes.iter().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let value: u16 = field.parse().ok()?;
        if value > 255 {
            return None;
        }
        *slot = value as u8;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(octets)
}

fn parse_strict_ipv6(address: &str) -> Option<Ipv6Addr> {
    if address.is_empty()
        || !address
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
    {
        return None;
    }
    address.parse::<Ipv6Addr>().ok()
}

fn is_link_local_v6(ip: Ipv6Addr) -> bool {
    let first = ip.segments()[0];
    (0xfe80..=0xfebf).contains(&first)
}

/// Checks whether `address` is a private LAN/link-local/Tailscale address
/// matching `packages/protocol/src/direct-flow.ts:isPrivateDirectAddress`.
pub fn is_private_direct_address(address: &str) -> bool {
    if address.contains(':') {
        let Some(ip) = parse_strict_ipv6(address) else {
            return false;
        };
        let prefix = ip.segments()[0];
        return (0xfe80..=0xfebf).contains(&prefix) || (0xfc00..=0xfdff).contains(&prefix);
    }
    let Some([first, second, _, _]) = parse_strict_ipv4(address) else {
        return false;
    };
    first == 10
        || (first == 172 && (16..=31).contains(&second))
        || (first == 192 && second == 168)
        || (first == 169 && second == 254)
        || (first == 100 && (64..=127).contains(&second))
}

/// Checks whether `address` is a strict IPv4 address in the Tailscale CGNAT range (`100.64.0.0/10`).
pub fn is_tailscale_ipv4(address: &str) -> bool {
    parse_strict_ipv4(address)
        .is_some_and(|[first, second, _, _]| first == 100 && (64..=127).contains(&second))
}

/// Returns the canonical IPv4 string or canonical RFC 5952 lowercase compressed IPv6 string
/// (matching WHATWG URL hostname without brackets) if `address` is a private direct address.
pub fn canonical_private_address(address: &str) -> Option<String> {
    if !is_private_direct_address(address) {
        return None;
    }
    if address.contains(':') {
        parse_strict_ipv6(address).map(|ip| ip.to_string())
    } else {
        let [a, b, c, d] = parse_strict_ipv4(address)?;
        Some(format!("{a}.{b}.{c}.{d}"))
    }
}

fn is_relay_loopback(hostname: &str) -> bool {
    if hostname == "localhost" || hostname == "[::1]" {
        return true;
    }
    parse_strict_ipv4(hostname).is_some_and(|[first, _, _, _]| first == 127)
}

#[derive(Debug, Clone)]
struct ParsedUrl {
    scheme: String,
    hostname: String,
    port: Option<u16>,
    host: String,
    origin: String,
    pathname: String,
    has_userinfo: bool,
    has_search: bool,
    has_hash: bool,
}

fn default_port_for_scheme(scheme: &str) -> Option<u16> {
    match scheme {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    }
}

fn parse_url_strict(raw: &str) -> Option<ParsedUrl> {
    // Reject ASCII control characters, leading/trailing whitespace, or spaces anywhere in origin/authority.
    if raw.is_empty()
        || raw
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7f || b == b'\\')
    {
        return None;
    }
    let sep = raw.find("://")?;
    let scheme_raw = &raw[..sep];
    if scheme_raw.is_empty() || !scheme_raw.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    let scheme = scheme_raw.to_ascii_lowercase();
    let default_port = default_port_for_scheme(&scheme)?;

    let rest = &raw[sep + 3..];
    let auth_end = rest
        .find(|c| matches!(c, '/' | '?' | '#'))
        .unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    let after_auth = &rest[auth_end..];

    if authority.is_empty() {
        return None;
    }

    let (has_userinfo, hostport) = match authority.rfind('@') {
        Some(idx) => (true, &authority[idx + 1..]),
        None => (false, authority),
    };
    if hostport.is_empty() {
        return None;
    }

    let (hostname, raw_port) = if hostport.starts_with('[') {
        let close = hostport.find(']')?;
        let inner = &hostport[1..close];
        let ip = parse_strict_ipv6(inner)?;
        let tail = &hostport[close + 1..];
        let port_str = if tail.is_empty() {
            None
        } else if let Some(p) = tail.strip_prefix(':') {
            Some(p)
        } else {
            return None;
        };
        (format!("[{ip}]"), port_str)
    } else {
        let (host_part, port_str) = match hostport.rfind(':') {
            Some(idx) => {
                // Reject multiple colons outside brackets (unbracketed IPv6).
                if hostport[..idx].contains(':') {
                    return None;
                }
                (&hostport[..idx], Some(&hostport[idx + 1..]))
            }
            None => (hostport, None),
        };
        if host_part.is_empty() {
            return None;
        }
        // Validate domain or IPv4 host.
        let lower = host_part.to_ascii_lowercase();
        if lower.bytes().any(|b| {
            !(b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'.' | b'_'))
        }) {
            return None;
        }
        // Check numeric-looking last label: in WHATWG URL, hosts ending in a numeric label must be valid IPv4.
        let last_label = lower.trim_end_matches('.').rsplit('.').next().unwrap_or("");
        if !last_label.is_empty() && last_label.bytes().all(|b| b.is_ascii_digit()) {
            let [a, b, c, d] = parse_strict_ipv4(&lower)?;
            (format!("{a}.{b}.{c}.{d}"), port_str)
        } else {
            if lower.starts_with('.') || lower.contains("..") {
                return None;
            }
            (lower, port_str)
        }
    };

    let port = match raw_port {
        None | Some("") => None,
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let num: u16 = p.parse().ok()?;
            if num == default_port {
                None
            } else {
                Some(num)
            }
        }
    };

    let host = match port {
        Some(p) => format!("{hostname}:{p}"),
        None => hostname.clone(),
    };
    let origin = format!("{scheme}://{host}");

    let (before_hash, has_hash) = match after_auth.find('#') {
        Some(idx) => (&after_auth[..idx], true),
        None => (after_auth, false),
    };
    let (path_part, has_search) = match before_hash.find('?') {
        Some(idx) => (&before_hash[..idx], true),
        None => (before_hash, false),
    };
    let pathname = if path_part.is_empty() {
        "/".to_owned()
    } else {
        path_part.to_owned()
    };

    Some(ParsedUrl {
        scheme,
        hostname,
        port,
        host,
        origin,
        pathname,
        has_userinfo,
        has_search,
        has_hash,
    })
}

fn is_canonical_origin(value: &str, secure: &str, loopback: &str) -> bool {
    let Some(parsed) = parse_url_strict(value) else {
        return false;
    };
    if parsed.origin != value {
        return false;
    }
    parsed.scheme == secure || (parsed.scheme == loopback && is_relay_loopback(&parsed.hostname))
}

/// Validates a `DirectLanInventory` payload matching `packages/protocol/src/direct-flow.ts:readDirectLanInventory`.
pub fn read_direct_lan_inventory(value: &Value) -> Option<DirectLanInventory> {
    let obj = value.as_object()?;
    if obj.len() != 3 {
        return None;
    }
    if obj.get("v")?.as_u64() != Some(DIRECT_FLOW_VERSION) {
        return None;
    }
    let enabled = obj.get("enabled")?.as_bool()?;
    let raw_endpoints = obj.get("endpoints")?.as_array()?;
    if raw_endpoints.len() > 4 || (!enabled && !raw_endpoints.is_empty()) {
        return None;
    }
    let mut endpoints = Vec::with_capacity(raw_endpoints.len());
    let mut seen_origins = HashSet::with_capacity(raw_endpoints.len());
    for item in raw_endpoints {
        let ep = item.as_object()?;
        if ep.len() != 2 {
            return None;
        }
        let origin = ep.get("origin")?.as_str()?;
        let spki_sha256 = ep.get("spkiSha256")?.as_str()?;
        if spki_sha256.len() != 43 {
            return None;
        }
        let _ = from_b64u_fixed::<32>(spki_sha256).ok()?;
        let parsed = parse_url_strict(origin)?;
        let addr = parsed
            .hostname
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(&parsed.hostname);
        if parsed.scheme != "wss"
            || parsed.origin != origin
            || parsed.port.is_none()
            || !is_private_direct_address(addr)
            || !seen_origins.insert(origin.to_owned())
        {
            return None;
        }
        endpoints.push(DirectLanEndpoint {
            origin: origin.to_owned(),
            spki_sha256: spki_sha256.to_owned(),
        });
    }
    Some(DirectLanInventory {
        v: DIRECT_FLOW_VERSION,
        enabled,
        endpoints,
    })
}

/// Evaluates a relay `welcome` split-direct transport offer and resolves the
/// `(issuer, audience)` authority pair, matching `directRelayOffer` (`live-relay.ts`)
/// combined with `directAuthority()` (`relay-client.ts`).
pub fn direct_relay_offer(
    welcome_relay_transport: bool,
    welcome_min_version: Option<u64>,
    welcome_relay_origin: Option<&str>,
    account_url: &str,
    live_relay_url: Option<&str>,
    allow_loopback: bool,
) -> Option<DirectAuthority> {
    if !welcome_relay_transport {
        return None;
    }
    if welcome_min_version != Some(RELAY_TRANSPORT_VERSION) {
        return None;
    }
    let configured = live_relay_url.filter(|s| !s.is_empty())?;
    let live = parse_url_strict(configured)?;
    let live_scheme_ok = live.scheme == "wss"
        || (allow_loopback && live.scheme == "ws" && is_relay_loopback(&live.hostname));
    if !live_scheme_ok
        || live.has_userinfo
        || live.has_hash
        || live.has_search
        || (live.pathname != "/" && live.pathname != "/ws")
        || welcome_relay_origin != Some(live.origin.as_str())
    {
        return None;
    }

    let account = parse_url_strict(account_url)?;
    if account.host == live.host {
        return None;
    }
    let issuer_scheme = match account.scheme.as_str() {
        "wss" | "https" => "https",
        "ws" | "http" => {
            if !is_relay_loopback(&account.hostname) {
                return None;
            }
            "http"
        }
        _ => return None,
    };
    let issuer = format!("{issuer_scheme}://{}", account.host);
    Some(DirectAuthority {
        issuer,
        audience: live.origin,
    })
}

// ---------------------------------------------------------------------------
// Relay Verification Keys & Relay Access JWT (`relay-access.ts`)
// ---------------------------------------------------------------------------

fn is_frame(msg: &Value, expected_type: &str, fields: &[&str]) -> bool {
    let Some(obj) = msg.as_object() else {
        return false;
    };
    obj.get("v").and_then(Value::as_u64) == Some(u64::from(PROTOCOL_VERSION))
        && obj.get("t").and_then(Value::as_str) == Some(expected_type)
        && obj.len() == fields.len() + 2
        && fields.iter().all(|key| obj.contains_key(*key))
}

/// Validates a `relay_keys` frame and extracts its `kid -> Ed25519 pubkey` map,
/// matching `apps/bosund/src/direct-listener.ts:55-65`.
pub fn relay_verification_keys(msg: &serde_json::Value) -> Option<HashMap<String, [u8; 32]>> {
    if !is_frame(msg, "relay_keys", &["keys"]) {
        return None;
    }
    let raw_keys = msg.get("keys")?.as_array()?;
    if raw_keys.len() > 4 {
        return None;
    }
    let mut keys = HashMap::with_capacity(raw_keys.len());
    for entry in raw_keys {
        let obj = entry.as_object()?;
        if obj.len() != 2 {
            return None;
        }
        let kid = obj.get("kid")?.as_str()?;
        if kid.is_empty()
            || kid.len() > 128
            || !kid.bytes().all(|b| (0x21..=0x7e).contains(&b))
            || keys.contains_key(kid)
        {
            return None;
        }
        let pub_str = obj.get("pub")?.as_str()?;
        if pub_str.len() != 43 {
            return None;
        }
        let key_bytes = from_b64u_fixed::<32>(pub_str).ok()?;
        keys.insert(kid.to_owned(), key_bytes);
    }
    Some(keys)
}

/// Deserializes a JSON object while rejecting any duplicate keys (including via `\uXXXX` escapes).
struct UniqueKeyObject(Map<String, Value>);

impl<'de> Deserialize<'de> for UniqueKeyObject {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct UniqueMapVisitor;

        impl<'de> Visitor<'de> for UniqueMapVisitor {
            type Value = UniqueKeyObject;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON object with unique keys")
            }

            fn visit_map<M>(self, mut access: M) -> Result<Self::Value, M::Error>
            where
                M: MapAccess<'de>,
            {
                let mut map = Map::new();
                while let Some((key, value)) = access.next_entry::<String, Value>()? {
                    if map.contains_key(&key) {
                        return Err(de::Error::custom("duplicate JSON key"));
                    }
                    map.insert(key, value);
                }
                Ok(UniqueKeyObject(map))
            }
        }

        deserializer.deserialize_map(UniqueMapVisitor)
    }
}

fn parse_jwt_object(segment: &str, fields: &[&str]) -> Option<Map<String, Value>> {
    let bytes = from_b64u(segment).ok()?;
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    let UniqueKeyObject(map) = serde_json::from_str(text).ok()?;
    if map.len() != fields.len() || !fields.iter().all(|f| map.contains_key(*f)) {
        return None;
    }
    Some(map)
}

fn parse_safe_int(val: &Value) -> Option<i64> {
    let n = val.as_i64()?;
    if (-MAX_SAFE_INTEGER_I64..=MAX_SAFE_INTEGER_I64).contains(&n) {
        Some(n)
    } else {
        None
    }
}

struct ParsedRelayClaims {
    iss: String,
    aud: String,
    account: String,
    device: String,
    role: String,
    pub_b64: String,
    iat: i64,
    exp: i64,
    public_key: [u8; 32],
}

fn parse_claims_map(map: &Map<String, Value>) -> Option<ParsedRelayClaims> {
    const CLAIM_FIELDS: &[&str] = &["iss", "aud", "account", "device", "role", "pub", "iat", "exp"];
    if map.len() != CLAIM_FIELDS.len() || !CLAIM_FIELDS.iter().all(|f| map.contains_key(*f)) {
        return None;
    }
    let iss = map.get("iss")?.as_str()?;
    let aud = map.get("aud")?.as_str()?;
    let account = map.get("account")?.as_str()?;
    let device = map.get("device")?.as_str()?;
    let role = map.get("role")?.as_str()?;
    let pub_b64 = map.get("pub")?.as_str()?;
    let iat = parse_safe_int(map.get("iat")?)?;
    let exp = parse_safe_int(map.get("exp")?)?;

    if !is_canonical_origin(iss, "https", "http")
        || !is_canonical_origin(aud, "wss", "ws")
        || !is_account_id(account)
        || (role != "client" && role != "machine")
        || pub_b64.len() != 43
        || exp <= iat
        || exp.checked_sub(iat)? > 120
    {
        return None;
    }
    let public_key = from_b64u_fixed::<32>(pub_b64).ok()?;
    if device_id_of(&public_key) != device {
        return None;
    }
    Some(ParsedRelayClaims {
        iss: iss.to_owned(),
        aud: aud.to_owned(),
        account: account.to_owned(),
        device: device.to_owned(),
        role: role.to_owned(),
        pub_b64: pub_b64.to_owned(),
        iat,
        exp,
        public_key,
    })
}

/// Verifies an Ed25519 `bosun-relay-access+jwt` credential, matching
/// `packages/crypto/src/relay-access.ts:verifyRelayAccessToken`.
pub fn verify_relay_access_token(
    token: &str,
    issuer: &str,
    audience: &str,
    keys: &HashMap<String, [u8; 32]>,
    now_secs: i64,
) -> Option<RelayAccessClaims> {
    if token.len() > MAX_TOKEN_BYTES
        || !(-MAX_SAFE_INTEGER_I64..=MAX_SAFE_INTEGER_I64).contains(&now_secs)
    {
        return None;
    }
    let mut parts = token.split('.');
    let header_seg = parts.next()?;
    let body_seg = parts.next()?;
    let sig_seg = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let header = parse_jwt_object(header_seg, &["alg", "typ", "kid"])?;
    let alg = header.get("alg")?.as_str()?;
    let typ = header.get("typ")?.as_str()?;
    let kid = header.get("kid")?.as_str()?;
    if alg != JWT_ALGORITHM || typ != JWT_TOKEN_TYPE || kid.is_empty() {
        return None;
    }

    let key = keys.get(kid)?;
    if sig_seg.len() != JWT_SIG_B64_LEN {
        return None;
    }

    let payload = parse_jwt_object(
        body_seg,
        &["iss", "aud", "account", "device", "role", "pub", "iat", "exp"],
    )?;
    let parsed = parse_claims_map(&payload)?;
    if parsed.iss != issuer
        || parsed.aud != audience
        || parsed.iat > now_secs.checked_add(5)?
        || parsed.exp <= now_secs
    {
        return None;
    }

    let sig_bytes = from_b64u_fixed::<64>(sig_seg).ok()?;
    let signing_input = format!("{header_seg}.{body_seg}");
    if !ed25519_verify(key, signing_input.as_bytes(), &sig_bytes) {
        return None;
    }

    Some(RelayAccessClaims {
        iss: parsed.iss,
        aud: parsed.aud,
        account: parsed.account,
        device: parsed.device,
        role: parsed.role,
        pub_b64: parsed.pub_b64,
        iat: parsed.iat,
        exp: parsed.exp,
        kid: kid.to_owned(),
        public_key: parsed.public_key,
    })
}

/// Issues a signed `bosun-relay-access+jwt` credential, matching
/// `packages/crypto/src/relay-access.ts:issueRelayAccessToken`.
pub fn issue_relay_access_token(
    claims: &serde_json::Value,
    kid: &str,
    signing_seed: &[u8; 32],
) -> Result<String, IdentityError> {
    let map = claims
        .as_object()
        .ok_or_else(|| IdentityError::invalid("invalid relay access credential"))?;
    let parsed = parse_claims_map(map)
        .ok_or_else(|| IdentityError::invalid("invalid relay access credential"))?;
    if kid.is_empty() || kid.len() > MAX_TOKEN_BYTES {
        return Err(IdentityError::invalid("invalid relay access credential"));
    }

    #[derive(Serialize)]
    struct Header<'a> {
        alg: &'static str,
        typ: &'static str,
        kid: &'a str,
    }
    #[derive(Serialize)]
    struct Body<'a> {
        iss: &'a str,
        aud: &'a str,
        account: &'a str,
        device: &'a str,
        role: &'a str,
        #[serde(rename = "pub")]
        pub_b64: &'a str,
        iat: i64,
        exp: i64,
    }

    let header_json = serde_json::to_vec(&Header {
        alg: JWT_ALGORITHM,
        typ: JWT_TOKEN_TYPE,
        kid,
    })?;
    let body_json = serde_json::to_vec(&Body {
        iss: &parsed.iss,
        aud: &parsed.aud,
        account: &parsed.account,
        device: &parsed.device,
        role: &parsed.role,
        pub_b64: &parsed.pub_b64,
        iat: parsed.iat,
        exp: parsed.exp,
    })?;
    let input = format!("{}.{}", b64u(&header_json), b64u(&body_json));
    if input.len() + 1 + JWT_SIG_B64_LEN > MAX_TOKEN_BYTES {
        return Err(IdentityError::invalid(
            "relay access credential exceeds its limit",
        ));
    }
    let sig = ed25519_sign(signing_seed, input.as_bytes());
    Ok(format!("{input}.{}", b64u(&sig)))
}

/// Computes `sha256(JCS({ v: 0, t: "machine_direct_auth", account, device, machine, origin, nonce, at }))`,
/// matching `packages/crypto/src/relay-access.ts:machineDirectAuthDigest`.
pub fn machine_direct_auth_digest(
    account: &str,
    device: &str,
    machine: &str,
    origin: &str,
    nonce: &str,
    at: i64,
) -> Result<[u8; 32], IdentityError> {
    #[derive(Serialize)]
    struct DirectAuthStatement<'a> {
        v: u8,
        t: &'static str,
        account: &'a str,
        device: &'a str,
        machine: &'a str,
        origin: &'a str,
        nonce: &'a str,
        at: i64,
    }
    let bytes = canonical_bytes(&DirectAuthStatement {
        v: PROTOCOL_VERSION,
        t: "machine_direct_auth",
        account,
        device,
        machine,
        origin,
        nonce,
        at,
    })?;
    Ok(sha256_parts(&[&bytes]))
}

// ---------------------------------------------------------------------------
// Network Interface Enumeration, Tailscale Certification & Monitor
// ---------------------------------------------------------------------------

#[cfg(unix)]
struct IfAddrsGuard(*mut libc::ifaddrs);

#[cfg(unix)]
impl Drop for IfAddrsGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { libc::freeifaddrs(self.0) };
        }
    }
}

#[cfg(unix)]
fn if_name_to_index(name: &str) -> u32 {
    let Ok(c_name) = std::ffi::CString::new(name) else {
        return 0;
    };
    unsafe { libc::if_nametoindex(c_name.as_ptr()) }
}

#[cfg(not(unix))]
fn if_name_to_index(_name: &str) -> u32 {
    0
}

#[cfg(unix)]
struct InterfaceSnapshot {
    up_flags: HashMap<String, u32>,
    rows: Vec<DirectAddress>,
}

#[cfg(unix)]
fn snapshot_private_interfaces() -> InterfaceSnapshot {
    let mut up_flags = HashMap::new();
    let mut rows = Vec::new();
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut head) } != 0 || head.is_null() {
        return InterfaceSnapshot { up_flags, rows };
    }
    let _guard = IfAddrsGuard(head);

    let mut cur = head;
    while !cur.is_null() {
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;

        if ifa.ifa_name.is_null() {
            continue;
        }
        let Ok(name) = unsafe { std::ffi::CStr::from_ptr(ifa.ifa_name) }.to_str() else {
            continue;
        };
        let flags = ifa.ifa_flags;
        let is_up = (flags & (libc::IFF_UP as u32)) != 0;
        let is_loopback = (flags & (libc::IFF_LOOPBACK as u32)) != 0;
        if is_up {
            up_flags.insert(name.to_owned(), flags);
        }
        if !is_up || is_loopback || ifa.ifa_addr.is_null() {
            continue;
        }
        let family = unsafe { (*ifa.ifa_addr).sa_family } as libc::c_int;
        let raw_ip = match family {
            libc::AF_INET => {
                let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
                IpAddr::V4(Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr)))
            }
            libc::AF_INET6 => {
                let sin6 = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in6) };
                let octets = sin6.sin6_addr.s6_addr;
                // On Darwin/BSD, KAME embeds the zone/interface index into bytes 2..4 of link-local IPv6 addresses.
                #[cfg(target_os = "macos")]
                let mut octets = octets;
                #[cfg(target_os = "macos")]
                if octets[0] == 0xfe && (octets[1] & 0xc0) == 0x80 {
                    octets[2] = 0;
                    octets[3] = 0;
                }
                IpAddr::V6(Ipv6Addr::from(octets))
            }
            _ => continue,
        };
        let Some(address) = canonical_private_address(&raw_ip.to_string()) else {
            continue;
        };
        let index = if_name_to_index(name);
        if index == 0 {
            continue;
        }
        let link_local = matches!(raw_ip, IpAddr::V6(v6) if is_link_local_v6(v6));
        let host = if link_local {
            format!("{address}%{name}")
        } else {
            address.clone()
        };
        rows.push(DirectAddress {
            host,
            address,
            name: name.to_owned(),
            index,
        });
    }

    InterfaceSnapshot { up_flags, rows }
}

#[cfg(unix)]
fn address_still_assigned(entry: &DirectAddress) -> bool {
    if if_name_to_index(&entry.name) != entry.index {
        return false;
    }
    let snap = snapshot_private_interfaces();
    snap.up_flags.contains_key(&entry.name)
        && snap
            .rows
            .iter()
            .any(|row| row.name == entry.name && row.address == entry.address)
}

#[cfg(not(unix))]
fn address_still_assigned(_entry: &DirectAddress) -> bool {
    false
}

fn socket_address_matches(local: SocketAddr, expected: &DirectAddress) -> bool {
    if let SocketAddr::V6(v6) = local {
        if v6.scope_id() != 0 && v6.scope_id() != expected.index {
            return false;
        }
    }
    let Some(canonical) = canonical_private_address(&local.ip().to_string()) else {
        return false;
    };
    canonical == expected.address && address_still_assigned(expected)
}

fn find_static_binary(paths: &'static [&'static str]) -> Option<&'static str> {
    paths.iter().copied().find(|p| Path::new(p).exists())
}

async fn run_bounded_stdout(binary: &str, args: &[&str], timeout_ms: u64) -> Option<String> {
    let mut cmd = tokio::process::Command::new(binary);
    cmd.args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;

    let read_fut = async {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = stdout.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            if buf.len() + n > 64 * 1024 {
                let _ = child.kill().await;
                return None;
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let status = child.wait().await.ok()?;
        if !status.success() {
            return None;
        }
        String::from_utf8(buf).ok()
    };

    match tokio::time::timeout(Duration::from_millis(timeout_ms), read_fut).await {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            None
        }
    }
}

async fn certified_tailscale_addresses() -> HashSet<String> {
    let Some(binary) = find_static_binary(TAILSCALE_BINARIES) else {
        return HashSet::new();
    };
    let Some(output) = run_bounded_stdout(binary, &["status", "--json", "--peers=false"], 2_000).await
    else {
        return HashSet::new();
    };
    let Ok(status) = serde_json::from_str::<Value>(&output) else {
        return HashSet::new();
    };
    if status.get("BackendState").and_then(Value::as_str) != Some("Running")
        || status.get("TUN").and_then(Value::as_bool) != Some(true)
    {
        return HashSet::new();
    }
    let Some(ips) = status
        .get("Self")
        .and_then(|s| s.get("TailscaleIPs"))
        .and_then(Value::as_array)
    else {
        return HashSet::new();
    };
    ips.iter()
        .filter_map(Value::as_str)
        .filter(|ip| is_tailscale_ipv4(ip))
        .map(str::to_owned)
        .collect()
}

fn is_kernel_tunnel(name: &str, flags: u32) -> bool {
    #[cfg(target_os = "macos")]
    {
        let valid_utun = name
            .strip_prefix("utun")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()));
        valid_utun && (flags & (libc::IFF_POINTOPOINT as u32)) != 0
    }
    #[cfg(target_os = "linux")]
    {
        let _ = flags;
        if name.is_empty()
            || name.len() > 15
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
        {
            return false;
        }
        let Ok(text) = fs::read_to_string(format!("/sys/class/net/{name}/tun_flags")) else {
            return false;
        };
        let trimmed = text.trim();
        let parsed = if let Some(hex) = trimmed
            .strip_prefix("0x")
            .or_else(|| trimmed.strip_prefix("0X"))
        {
            u64::from_str_radix(hex, 16).ok()
        } else {
            trimmed.parse::<u64>().ok()
        };
        parsed.is_some_and(|val| (val & 0xf) == 1)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (name, flags);
        false
    }
}

/// Enumerates UP, non-loopback private LAN & certified Tailscale addresses, sorted by
/// `(index, address)` and capped at 4, matching `apps/bosund/src/direct-network.ts:directAddresses`.
pub async fn discover_direct_addresses() -> Vec<DirectAddress> {
    #[cfg(unix)]
    {
        let snap = snapshot_private_interfaces();
        let tailscale = if snap.rows.iter().any(|row| is_tailscale_ipv4(&row.address)) {
            certified_tailscale_addresses().await
        } else {
            HashSet::new()
        };
        let mut selected = Vec::new();
        for row in &snap.rows {
            if is_tailscale_ipv4(&row.address) {
                let unique = snap
                    .rows
                    .iter()
                    .filter(|other| other.address == row.address)
                    .count()
                    == 1;
                let flags = snap.up_flags.get(&row.name).copied().unwrap_or(0);
                if !tailscale.contains(&row.address)
                    || !unique
                    || !is_kernel_tunnel(&row.name, flags)
                {
                    continue;
                }
            }
            if !address_still_assigned(row) {
                continue;
            }
            selected.push(row.clone());
        }
        selected.sort_by(|a, b| a.index.cmp(&b.index).then_with(|| a.address.cmp(&b.address)));
        selected.truncate(4);
        selected
    }
    #[cfg(not(unix))]
    {
        Vec::new()
    }
}

// ---------------------------------------------------------------------------
// DirectCertificates: Owner-Only PEM Storage, OpenSSL Gen, Pure-Rust ASN.1 DER
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct DirectCertificate {
    pub key: String,
    pub cert: String,
    pub pin: String,
    pub expires_at: i64,
    certified_key: Arc<CertifiedKey>,
}

impl fmt::Debug for DirectCertificate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DirectCertificate")
            .field("pin", &self.pin)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Manages owner-only (`0700` dir, `0600` files, `O_NOFOLLOW`) EC P-256 self-signed TLS
/// certificates at `<home>/direct-tls/{tls.pem,tls-next.pem}`.
#[derive(Debug, Clone)]
pub struct DirectCertificates {
    dir: PathBuf,
}

#[derive(Debug)]
struct DynamicCertResolver {
    current: RwLock<Arc<CertifiedKey>>,
}

impl DynamicCertResolver {
    fn new(cert: Arc<CertifiedKey>) -> Self {
        Self {
            current: RwLock::new(cert),
        }
    }

    fn rotate(&self, next: Arc<CertifiedKey>) {
        if let Ok(mut guard) = self.current.write() {
            *guard = next;
        }
    }
}

impl ResolvesServerCert for DynamicCertResolver {
    fn resolve(&self, _client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        self.current.read().ok().map(|guard| Arc::clone(&*guard))
    }
}

fn read_der_tlv(input: &[u8]) -> Result<(u8, &[u8], &[u8], &[u8]), DirectLanError> {
    if input.len() < 2 {
        return Err(DirectLanError::Certificate("truncated ASN.1 DER TLV".into()));
    }
    let tag = input[0];
    let first_len = input[1];
    let (header_len, len) = if first_len < 0x80 {
        (2usize, usize::from(first_len))
    } else if first_len == 0x80 {
        return Err(DirectLanError::Certificate(
            "indefinite length not allowed in DER".into(),
        ));
    } else {
        let count = usize::from(first_len & 0x7f);
        if count == 0 || count > 4 || input.len() < 2 + count {
            return Err(DirectLanError::Certificate(
                "invalid ASN.1 DER length encoding".into(),
            ));
        }
        if input[2] == 0 {
            return Err(DirectLanError::Certificate(
                "non-canonical ASN.1 DER length".into(),
            ));
        }
        let mut val: usize = 0;
        for &b in &input[2..2 + count] {
            val = (val << 8) | usize::from(b);
        }
        if val < 0x80 {
            return Err(DirectLanError::Certificate(
                "non-minimal ASN.1 DER length".into(),
            ));
        }
        (2 + count, val)
    };
    let end = header_len
        .checked_add(len)
        .filter(|&e| e <= input.len())
        .ok_or_else(|| DirectLanError::Certificate("ASN.1 DER length exceeds input".into()))?;
    Ok((tag, &input[..end], &input[header_len..end], &input[end..]))
}

fn expect_der_tag<'a>(
    input: &'a [u8],
    expected: u8,
) -> Result<(&'a [u8], &'a [u8], &'a [u8]), DirectLanError> {
    let (tag, full, value, rest) = read_der_tlv(input)?;
    if tag != expected {
        return Err(DirectLanError::Certificate(format!(
            "unexpected ASN.1 tag 0x{tag:02x}, expected 0x{expected:02x}"
        )));
    }
    Ok((full, value, rest))
}

fn parse_ascii_digits(bytes: &[u8]) -> Result<u32, DirectLanError> {
    if bytes.is_empty() || !bytes.iter().all(|b| b.is_ascii_digit()) {
        return Err(DirectLanError::Certificate(
            "invalid digits in X.509 time".into(),
        ));
    }
    let s = std::str::from_utf8(bytes)
        .map_err(|_| DirectLanError::Certificate("invalid UTF-8 in X.509 time".into()))?;
    s.parse::<u32>()
        .map_err(|_| DirectLanError::Certificate("out-of-range X.509 time".into()))
}

fn parse_x509_time_ms(tag: u8, value: &[u8]) -> Result<i64, DirectLanError> {
    let (year, rest) = match tag {
        0x17 => {
            // UTCTime: YYMMDDHHMMSSZ
            if value.len() != 13 || value[12] != b'Z' {
                return Err(DirectLanError::Certificate("invalid X.509 UTCTime".into()));
            }
            let yy = parse_ascii_digits(&value[0..2])? as i32;
            let year = if yy >= 50 { 1900 + yy } else { 2000 + yy };
            (year, &value[2..12])
        }
        0x18 => {
            // GeneralizedTime: YYYYMMDDHHMMSSZ
            if value.len() != 15 || value[14] != b'Z' {
                return Err(DirectLanError::Certificate(
                    "invalid X.509 GeneralizedTime".into(),
                ));
            }
            let year = parse_ascii_digits(&value[0..4])? as i32;
            (year, &value[4..14])
        }
        _ => {
            return Err(DirectLanError::Certificate(format!(
                "invalid X.509 time tag 0x{tag:02x}"
            )))
        }
    };
    let month = parse_ascii_digits(&rest[0..2])?;
    let day = parse_ascii_digits(&rest[2..4])?;
    let hour = parse_ascii_digits(&rest[4..6])?;
    let minute = parse_ascii_digits(&rest[6..8])?;
    let second = parse_ascii_digits(&rest[8..10])?;
    let dt = NaiveDate::from_ymd_opt(year, month, day)
        .and_then(|d| d.and_hms_opt(hour, minute, second))
        .ok_or_else(|| DirectLanError::Certificate("invalid X.509 calendar date".into()))?;
    Ok(dt.and_utc().timestamp_millis())
}

/// Parses a DER-encoded X.509 certificate, verifies its SubjectPublicKeyInfo is EC P-256
/// (`prime256v1`), and returns `(raw_spki_der, uncompressed_ec_point, not_after_ms)`.
fn parse_x509_p256_spki_and_expiry(
    cert_der: &[u8],
) -> Result<(Vec<u8>, Vec<u8>, i64), DirectLanError> {
    // OID 1.2.840.10045.2.1 (id-ecPublicKey)
    const OID_EC_PUBLIC_KEY: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
    // OID 1.2.840.10045.3.1.7 (prime256v1 / secp256r1)
    const OID_PRIME256V1: &[u8] = &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];

    let (_, cert_seq, trailing) = expect_der_tag(cert_der, 0x30)?;
    if !trailing.is_empty() {
        return Err(DirectLanError::Certificate(
            "trailing bytes after X.509 certificate".into(),
        ));
    }
    let (_, tbs, _) = expect_der_tag(cert_seq, 0x30)?;

    // Optional explicit [0] version
    let mut cursor = tbs;
    if cursor.first() == Some(&0xa0) {
        let (_, _, rest) = expect_der_tag(cursor, 0xa0)?;
        cursor = rest;
    }
    // serialNumber (INTEGER)
    let (_, _, cursor) = expect_der_tag(cursor, 0x02)?;
    // signature (AlgorithmIdentifier SEQUENCE)
    let (_, _, cursor) = expect_der_tag(cursor, 0x30)?;
    // issuer (Name SEQUENCE)
    let (_, _, cursor) = expect_der_tag(cursor, 0x30)?;
    // validity (SEQUENCE { notBefore, notAfter })
    let (_, validity, cursor) = expect_der_tag(cursor, 0x30)?;
    let (nb_tag, _, nb_val, val_rest) = read_der_tlv(validity)?;
    let _ = parse_x509_time_ms(nb_tag, nb_val)?;
    let (na_tag, _, na_val, val_tail) = read_der_tlv(val_rest)?;
    if !val_tail.is_empty() {
        return Err(DirectLanError::Certificate(
            "trailing bytes in X.509 validity".into(),
        ));
    }
    let expires_at_ms = parse_x509_time_ms(na_tag, na_val)?;

    // subject (Name SEQUENCE)
    let (_, _, cursor) = expect_der_tag(cursor, 0x30)?;
    // subjectPublicKeyInfo (SEQUENCE)
    let (spki_full, spki_val, _) = expect_der_tag(cursor, 0x30)?;

    // Verify AlgorithmIdentifier == (id-ecPublicKey, prime256v1)
    let (_, alg_val, spki_rest) = expect_der_tag(spki_val, 0x30)?;
    let (_, alg_oid, alg_rest) = expect_der_tag(alg_val, 0x06)?;
    let (_, curve_oid, alg_tail) = expect_der_tag(alg_rest, 0x06)?;
    if alg_oid != OID_EC_PUBLIC_KEY || curve_oid != OID_PRIME256V1 || !alg_tail.is_empty() {
        return Err(DirectLanError::Certificate(
            "private TLS certificate must use EC prime256v1".into(),
        ));
    }
    // Verify subjectPublicKey BIT STRING is a valid uncompressed P-256 point (0x00 unused bits + 0x04 + 64 bytes)
    let (_, pk_bits, pk_tail) = expect_der_tag(spki_rest, 0x03)?;
    if !pk_tail.is_empty() || pk_bits.len() != 66 || pk_bits[0] != 0x00 || pk_bits[1] != 0x04 {
        return Err(DirectLanError::Certificate(
            "invalid EC P-256 public key bitstring".into(),
        ));
    }

    Ok((spki_full.to_vec(), pk_bits[1..].to_vec(), expires_at_ms))
}

fn extract_pem_block(pem: &str, begin_marker: &str, end_marker: &str) -> Option<(String, Vec<u8>)> {
    let start = pem.find(begin_marker)?;
    let after_begin = start + begin_marker.len();
    let end_rel = pem[after_begin..].find(end_marker)?;
    let body = &pem[after_begin..after_begin + end_rel];
    let full = pem[start..after_begin + end_rel + end_marker.len()].to_owned();
    let cleaned: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return None;
    }
    let der = BASE64_STANDARD.decode(cleaned.as_bytes()).ok()?;
    Some((full, der))
}

/// Encodes a DER TLV (tag + length + payload).
fn der_wrap(tag: u8, payload: &[u8]) -> Vec<u8> {
    let len = payload.len();
    let mut out = Vec::with_capacity(1 + 5 + len);
    out.push(tag);
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push((len & 0xff) as u8);
    }
    out.extend_from_slice(payload);
    out
}

/// Parses one DER TLV element at `input`, returning `(tag, value_slice, rest)`.
fn der_read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let &tag = input.first()?;
    let &len_byte = input.get(1)?;
    let (len, header_len) = if len_byte < 0x80 {
        (len_byte as usize, 2)
    } else {
        let count = (len_byte & 0x7f) as usize;
        if count == 0 || count > 4 || input.len() < 2 + count {
            return None;
        }
        let mut v = 0usize;
        for &b in &input[2..2 + count] {
            v = (v << 8) | (b as usize);
        }
        (v, 2 + count)
    };
    let end = header_len.checked_add(len)?;
    if end > input.len() {
        return None;
    }
    Some((tag, &input[header_len..end], &input[end..]))
}

/// Normalizes an RFC 5915 SEC1 `ECPrivateKey` whose P-256 `privateKey` OCTET STRING was emitted
/// without leading zero padding (e.g., 31 bytes by macOS LibreSSL 3.3.6, 1/256 keygens) into a
/// canonical fixed 32-byte scalar so `ring` accepts it deterministically.
fn pad_sec1_p256_scalar(sec1_der: &[u8]) -> Option<Vec<u8>> {
    let (seq_tag, seq_body, trailing) = der_read_tlv(sec1_der)?;
    if seq_tag != 0x30 || !trailing.is_empty() {
        return None;
    }
    let (ver_tag, ver_val, after_ver) = der_read_tlv(seq_body)?;
    if ver_tag != 0x02 || ver_val != [1u8] {
        return None;
    }
    let (key_tag, key_val, rest) = der_read_tlv(after_ver)?;
    if key_tag != 0x04 || key_val.is_empty() || key_val.len() >= 32 {
        return None;
    }
    let mut padded = [0u8; 32];
    padded[32 - key_val.len()..].copy_from_slice(key_val);
    let mut new_body = Vec::with_capacity(seq_body.len() + (32 - key_val.len()));
    new_body.extend_from_slice(&der_wrap(0x02, ver_val));
    new_body.extend_from_slice(&der_wrap(0x04, &padded));
    new_body.extend_from_slice(rest);
    Some(der_wrap(0x30, &new_body))
}

/// Normalizes PKCS#8 `PrivateKeyInfo` wrapping a short-scalar SEC1 P-256 `ECPrivateKey`.
fn pad_pkcs8_p256_scalar(pkcs8_der: &[u8]) -> Option<Vec<u8>> {
    let (seq_tag, seq_body, trailing) = der_read_tlv(pkcs8_der)?;
    if seq_tag != 0x30 || !trailing.is_empty() {
        return None;
    }
    let (ver_tag, ver_val, after_ver) = der_read_tlv(seq_body)?;
    if ver_tag != 0x02 || ver_val != [0u8] {
        return None;
    }
    let (alg_tag, alg_val, after_alg) = der_read_tlv(after_ver)?;
    if alg_tag != 0x30 {
        return None;
    }
    let (oct_tag, oct_val, rest) = der_read_tlv(after_alg)?;
    if oct_tag != 0x04 {
        return None;
    }
    let fixed_sec1 = pad_sec1_p256_scalar(oct_val)?;
    let mut new_body = Vec::with_capacity(seq_body.len() + 4);
    new_body.extend_from_slice(&der_wrap(0x02, ver_val));
    new_body.extend_from_slice(&der_wrap(0x30, alg_val));
    new_body.extend_from_slice(&der_wrap(0x04, &fixed_sec1));
    new_body.extend_from_slice(rest);
    Some(der_wrap(0x30, &new_body))
}

fn load_ecdsa_signing_key(
    private_key_der: &PrivateKeyDer<'_>,
) -> Result<Arc<dyn rustls::sign::SigningKey>, DirectLanError> {
    if let Ok(key) = rustls::crypto::ring::sign::any_ecdsa_type(private_key_der) {
        return Ok(key);
    }
    // LibreSSL 3.3.6 (macOS /usr/bin/openssl) occasionally strips leading 0x00 bytes from P-256
    // scalars (31-byte OCTET STRING, ~1/256 keygens). Normalize to fixed 32-byte RFC 5915 encoding.
    let normalized = match private_key_der {
        PrivateKeyDer::Pkcs8(k) => pad_pkcs8_p256_scalar(k.secret_pkcs8_der())
            .map(|der| PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(der))),
        PrivateKeyDer::Sec1(k) => pad_sec1_p256_scalar(k.secret_sec1_der())
            .map(|der| PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(der))),
        _ => None,
    };
    if let Some(norm) = normalized {
        if let Ok(key) = rustls::crypto::ring::sign::any_ecdsa_type(&norm) {
            return Ok(key);
        }
    }
    Err(DirectLanError::Certificate(
        "invalid private TLS key".into(),
    ))
}

fn parse_certificate_bundle(pem: &str) -> Result<DirectCertificate, DirectLanError> {
    let (cert_pem, cert_der) = extract_pem_block(
        pem,
        "-----BEGIN CERTIFICATE-----",
        "-----END CERTIFICATE-----",
    )
    .ok_or_else(|| DirectLanError::Certificate("invalid private TLS material".into()))?;

    let (key_pem, private_key_der) = if let Some((k, der)) = extract_pem_block(
        pem,
        "-----BEGIN PRIVATE KEY-----",
        "-----END PRIVATE KEY-----",
    ) {
        (k, PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(der)))
    } else if let Some((k, der)) = extract_pem_block(
        pem,
        "-----BEGIN EC PRIVATE KEY-----",
        "-----END EC PRIVATE KEY-----",
    ) {
        (k, PrivateKeyDer::Sec1(PrivateSec1KeyDer::from(der)))
    } else {
        return Err(DirectLanError::Certificate(
            "invalid private TLS material".into(),
        ));
    };

    let (spki_der, ec_pub_point, expires_at) = parse_x509_p256_spki_and_expiry(&cert_der)?;
    let signing_key = load_ecdsa_signing_key(&private_key_der)?;

    // Verify private key is ECDSA P-256 and cryptographically matches the certificate public key.
    let signer = signing_key
        .choose_scheme(&[rustls::SignatureScheme::ECDSA_NISTP256_SHA256])
        .ok_or_else(|| DirectLanError::Certificate("private TLS key is not EC P-256".into()))?;
    let challenge = random_bytes::<32>();
    let sig = signer
        .sign(&challenge)
        .map_err(|_| DirectLanError::Certificate("private TLS key failed to sign probe".into()))?;
    let provider = ring_crypto_provider();
    let matched = provider
        .signature_verification_algorithms
        .mapping
        .iter()
        .find(|(scheme, _)| *scheme == rustls::SignatureScheme::ECDSA_NISTP256_SHA256)
        .is_some_and(|(_, algs)| {
            algs.iter()
                .any(|alg| alg.verify_signature(&ec_pub_point, &challenge, &sig).is_ok())
        });
    if !matched {
        return Err(DirectLanError::Certificate(
            "private TLS key does not match certificate".into(),
        ));
    }

    let certified_key = CertifiedKey::new(vec![CertificateDer::from(cert_der)], signing_key);

    let pin = b64u(&sha256_parts(&[&spki_der]));
    Ok(DirectCertificate {
        key: key_pem,
        cert: cert_pem,
        pin,
        expires_at,
        certified_key: Arc::new(certified_key),
    })
}

impl DirectCertificates {
    pub fn new(home: impl Into<PathBuf>) -> Self {
        Self {
            dir: home.into().join("direct-tls"),
        }
    }

    fn check_directory(&self) -> Result<(), DirectLanError> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, MetadataExt};
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            match builder.create(&self.dir) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(DirectLanError::Io(err)),
            }
            let info = fs::symlink_metadata(&self.dir)?;
            let uid = unsafe { libc::geteuid() };
            if !info.is_dir() || info.uid() != uid || (info.mode() & 0o077) != 0 {
                return Err(DirectLanError::Certificate(
                    "private TLS directory is not owner-only".into(),
                ));
            }
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(&self.dir)?;
        }
        Ok(())
    }

    pub fn read(&self, staged: bool) -> Result<Option<DirectCertificate>, DirectLanError> {
        self.check_directory()?;
        let path = self
            .dir
            .join(if staged { STAGED_CERT_FILE } else { CURRENT_CERT_FILE });

        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::OpenOptionsExt;
            match OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&path)
            {
                Ok(f) => f,
                Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(err) => return Err(DirectLanError::Io(err)),
            }
        };
        #[cfg(not(unix))]
        let file = match fs::File::open(&path) {
            Ok(f) => f,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(DirectLanError::Io(err)),
        };

        let meta = file.metadata()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let uid = unsafe { libc::geteuid() };
            if !meta.is_file()
                || meta.uid() != uid
                || (meta.mode() & 0o077) != 0
                || meta.len() > MAX_CERT_FILE_BYTES
            {
                return Err(DirectLanError::Certificate(
                    "private TLS key file is not owner-only".into(),
                ));
            }
        }
        #[cfg(not(unix))]
        {
            if !meta.is_file() || meta.len() > MAX_CERT_FILE_BYTES {
                return Err(DirectLanError::Certificate(
                    "private TLS key file is invalid".into(),
                ));
            }
        }

        let mut buf = Vec::with_capacity(meta.len() as usize);
        file.take(MAX_CERT_FILE_BYTES + 1).read_to_end(&mut buf)?;
        if (buf.len() as u64) > MAX_CERT_FILE_BYTES {
            return Err(DirectLanError::Certificate(
                "private TLS key file exceeds limit".into(),
            ));
        }
        let pem = String::from_utf8(buf)
            .map_err(|_| DirectLanError::Certificate("private TLS material is not UTF-8".into()))?;
        let cert = parse_certificate_bundle(&pem)?;
        Ok(Some(cert))
    }

    pub async fn stage(&self) -> Result<DirectCertificate, DirectLanError> {
        self.check_directory()?;
        let binary = find_static_binary(OPENSSL_BINARIES).ok_or_else(|| {
            DirectLanError::Certificate("local certificate generator is unavailable".into())
        })?;

        let suffix = b64u(&random_bytes::<9>());
        let work = self.dir.join(format!(".key-{suffix}"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&work)?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir(&work)?;
        }

        let key_file = work.join("key.pem");
        let cert_file = work.join("cert.pem");
        let bundle_file = work.join("bundle.pem");

        struct WorkDirGuard {
            files: [PathBuf; 3],
            dir: PathBuf,
        }
        impl Drop for WorkDirGuard {
            fn drop(&mut self) {
                for path in &self.files {
                    let _ = fs::remove_file(path);
                }
                let _ = fs::remove_dir(&self.dir);
            }
        }
        let _cleanup = WorkDirGuard {
            files: [key_file.clone(), cert_file.clone(), bundle_file.clone()],
            dir: work.clone(),
        };

        let mut cmd = tokio::process::Command::new(binary);
        cmd.args([
            "req",
            "-new",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-pkeyopt",
            "ec_param_enc:named_curve",
            "-x509",
            "-nodes",
            "-sha256",
            "-days",
            "365",
            "-subj",
            "/CN=Bosun Direct",
            "-keyout",
        ])
        .arg(&key_file)
        .arg("-out")
        .arg(&cert_file)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);

        let mut child = cmd.spawn()?;
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .map_err(|_| {
                DirectLanError::Certificate("local certificate generation timed out".into())
            })??;
        if !status.success() {
            return Err(DirectLanError::Certificate(
                "local certificate generation failed".into(),
            ));
        }

        let key_pem = fs::read_to_string(&key_file)?;
        let cert_pem = fs::read_to_string(&cert_file)?;

        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut out = opts.open(&bundle_file)?;
        out.write_all(key_pem.as_bytes())?;
        out.write_all(cert_pem.as_bytes())?;
        out.sync_all()?;
        drop(out);

        fs::rename(&bundle_file, self.dir.join(STAGED_CERT_FILE))?;
        self.read(true)?.ok_or_else(|| {
            DirectLanError::Certificate("private TLS material was not written".into())
        })
    }

    pub fn promote(&self) -> Result<(), DirectLanError> {
        self.check_directory()?;
        fs::rename(
            self.dir.join(STAGED_CERT_FILE),
            self.dir.join(CURRENT_CERT_FILE),
        )?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Sliding Rate Window (`packages/protocol/src/rate-window.ts`)
// ---------------------------------------------------------------------------

struct RateWindow {
    limit: usize,
    capacity: usize,
    order: VecDeque<String>,
    entries: HashMap<String, Vec<u64>>,
}

impl RateWindow {
    fn new(limit: usize, capacity: usize) -> Self {
        Self {
            limit,
            capacity,
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn take(&mut self, key: &str, now_ms: u64) -> bool {
        let cutoff = now_ms.saturating_sub(60_000);
        while let Some(front) = self.order.front() {
            let expired = self
                .entries
                .get(front)
                .and_then(|v| v.last())
                .is_none_or(|&last| last <= cutoff);
            if !expired {
                break;
            }
            if let Some(removed) = self.order.pop_front() {
                self.entries.remove(&removed);
            }
        }
        if !self.entries.contains_key(key) && self.entries.len() >= self.capacity {
            return false;
        }
        let mut recent = self
            .entries
            .remove(key)
            .map(|v| v.into_iter().filter(|&t| t > cutoff).collect::<Vec<_>>())
            .unwrap_or_default();
        if recent.len() >= self.limit {
            self.entries.insert(key.to_owned(), recent);
            return false;
        }
        recent.push(now_ms);
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_owned());
        self.entries.insert(key.to_owned(), recent);
        true
    }
}

// ---------------------------------------------------------------------------
// Bounded Per-Peer Direct Send Queue (`direct-send-queue.ts`)
// ---------------------------------------------------------------------------

struct OutboundEntry {
    id: String,
    text: String,
    bytes: usize,
    deadline_ms: i64,
    waiting: bool,
    retry_at_ms: Option<i64>,
}

pub(crate) struct PeerOutboundQueue {
    entries: VecDeque<OutboundEntry>,
    pending_ids: HashSet<String>,
    bytes: usize,
}

impl PeerOutboundQueue {
    pub(crate) fn new() -> Self {
        Self {
            entries: VecDeque::new(),
            pending_ids: HashSet::new(),
            bytes: 0,
        }
    }

    pub(crate) fn enqueue(
        &mut self,
        id: String,
        text: String,
        now_ms: i64,
        global_bytes: &mut usize,
    ) -> bool {
        let bytes = text.len();
        if bytes > MAX_DIRECT_BYTES
            || self.pending_ids.contains(&id)
            || self.entries.len() >= MAX_PEER_FRAMES
            || self.bytes + bytes > MAX_PEER_BYTES
            || *global_bytes + bytes > MAX_TOTAL_QUEUE_BYTES
        {
            return false;
        }
        *global_bytes += bytes;
        self.bytes += bytes;
        self.pending_ids.insert(id.clone());
        self.entries.push_back(OutboundEntry {
            id,
            text,
            bytes,
            deadline_ms: now_ms + OUTBOUND_RETRY_WINDOW_MS,
            waiting: false,
            retry_at_ms: None,
        });
        true
    }

    pub(crate) fn clear(&mut self, global_bytes: &mut usize) {
        *global_bytes = global_bytes.saturating_sub(self.bytes);
        self.bytes = 0;
        self.pending_ids.clear();
        self.entries.clear();
    }

    /// Returns the text to write right now if the head entry is ready to send.
    /// Returns `Err(())` if the head entry has expired and the queue was cleared.
    pub(crate) fn next_to_send(&mut self, now_ms: i64, global_bytes: &mut usize) -> Result<Option<String>, ()> {
        let Some(head) = self.entries.front_mut() else {
            return Ok(None);
        };
        if head.waiting {
            if now_ms >= head.deadline_ms {
                self.clear(global_bytes);
                return Err(());
            }
            return Ok(None);
        }
        if let Some(retry_at) = head.retry_at_ms {
            if now_ms < retry_at {
                return Ok(None);
            }
            head.retry_at_ms = None;
        }
        if now_ms >= head.deadline_ms {
            self.clear(global_bytes);
            return Err(());
        }
        head.waiting = true;
        Ok(Some(head.text.clone()))
    }

    /// Returns the next wakeup timestamp (ms) for either an in-flight deadline or a busy retry.
    pub(crate) fn next_timer_ms(&self) -> Option<i64> {
        let head = self.entries.front()?;
        if head.waiting {
            Some(head.deadline_ms)
        } else {
            head.retry_at_ms
        }
    }

    /// Handles a `forwarded` or `error` (`busy` or fatal) reply from the peer.
    /// Returns `true` if the frame was consumed by the outbound queue.
    pub(crate) fn handle_reply(
        &mut self,
        msg: &Value,
        now_ms: i64,
        global_bytes: &mut usize,
    ) -> bool {
        let Some(obj) = msg.as_object() else {
            return false;
        };
        if obj.get("v").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION)) {
            return false;
        }
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            return false;
        };
        if !self.pending_ids.contains(id) {
            return false;
        }
        let Some(head) = self.entries.front() else {
            return false;
        };
        if head.id != id || !head.waiting {
            return false;
        }
        let Some(t) = obj.get("t").and_then(Value::as_str) else {
            return false;
        };
        if t == "forwarded" && obj.len() == 3 {
            if let Some(done) = self.entries.pop_front() {
                self.pending_ids.remove(&done.id);
                self.bytes = self.bytes.saturating_sub(done.bytes);
                *global_bytes = global_bytes.saturating_sub(done.bytes);
            }
            return true;
        }
        if t != "error" {
            return false;
        }
        let code = obj.get("code").and_then(Value::as_str);
        if code != Some("busy") {
            self.clear(global_bytes);
            return true;
        }
        if obj.len() != 5 {
            return false;
        }
        let Some(retry_after_ms) = obj.get("retryAfterMs").and_then(Value::as_i64) else {
            return false;
        };
        if !(100..=5000).contains(&retry_after_ms) {
            return false;
        }
        let jitter = i64::from(random_bytes::<1>()[0]) % 100;
        let delay = retry_after_ms + jitter;
        if let Some(head_mut) = self.entries.front_mut() {
            head_mut.waiting = false;
            if now_ms + delay >= head_mut.deadline_ms {
                self.clear(global_bytes);
            } else {
                head_mut.retry_at_ms = Some(now_ms + delay);
            }
        }
        true
    }
}

// ---------------------------------------------------------------------------
// Prefixed AsyncRead/AsyncWrite Wrapper for Strict HTTP Header Inspection
// ---------------------------------------------------------------------------

struct PrefixedStream<S> {
    prefix: Cursor<Vec<u8>>,
    inner: S,
}

impl<S: AsyncRead + Unpin> AsyncRead for PrefixedStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let pos = self.prefix.position() as usize;
        let slice = self.prefix.get_ref();
        if pos < slice.len() {
            let remaining = &slice[pos..];
            let n = remaining.len().min(buf.remaining());
            buf.put_slice(&remaining[..n]);
            self.prefix.set_position((pos + n) as u64);
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for PrefixedStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

enum HttpUpgradeCheck {
    ValidWsUpgrade(Vec<u8>),
    NotFound,
    Invalid,
}

async fn read_and_check_http_upgrade<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
) -> HttpUpgradeCheck {
    let mut buf = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    let header_end = loop {
        if buf.len() >= MAX_HTTP_HEADER_BYTES {
            return HttpUpgradeCheck::Invalid;
        }
        match stream.read(&mut byte).await {
            Ok(0) => return HttpUpgradeCheck::Invalid,
            Ok(_) => {
                buf.push(byte[0]);
                if buf.len() >= 4 && &buf[buf.len() - 4..] == b"\r\n\r\n" {
                    break buf.len();
                }
            }
            Err(_) => return HttpUpgradeCheck::Invalid,
        }
    };

    let Ok(header_str) = std::str::from_utf8(&buf[..header_end]) else {
        return HttpUpgradeCheck::Invalid;
    };
    let mut lines = header_str.split("\r\n");
    let Some(request_line) = lines.next() else {
        return HttpUpgradeCheck::Invalid;
    };
    let mut parts = request_line.split(' ');
    let (Some(method), Some(target), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return HttpUpgradeCheck::Invalid;
    };
    if !version.starts_with("HTTP/1.") {
        return HttpUpgradeCheck::Invalid;
    }

    let mut has_upgrade_ws = false;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("upgrade")
                && val.trim().eq_ignore_ascii_case("websocket")
            {
                has_upgrade_ws = true;
            }
        }
    }

    if method != "GET" || target != "/ws" || !has_upgrade_ws {
        return HttpUpgradeCheck::NotFound;
    }
    HttpUpgradeCheck::ValidWsUpgrade(buf)
}

// ---------------------------------------------------------------------------
// IPv6 IPV6_V6ONLY + Scope-ID TCP Binding
// ---------------------------------------------------------------------------

#[cfg(unix)]
fn bind_ipv6_only(ip: Ipv6Addr, scope_id: u32) -> io::Result<TcpListener> {
    use std::os::fd::{FromRawFd, OwnedFd};

    let fd = unsafe { libc::socket(libc::AF_INET6, libc::SOCK_STREAM, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };

    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let one: libc::c_int = 1;
    if unsafe {
        libc::setsockopt(
            fd,
            libc::IPPROTO_IPV6,
            libc::IPV6_V6ONLY,
            (&one as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }

    let mut addr: libc::sockaddr_in6 = unsafe { std::mem::zeroed() };
    #[cfg(target_os = "macos")]
    {
        addr.sin6_len = std::mem::size_of::<libc::sockaddr_in6>() as u8;
    }
    addr.sin6_family = libc::AF_INET6 as libc::sa_family_t;
    addr.sin6_port = 0u16.to_be();
    addr.sin6_flowinfo = 0;
    addr.sin6_addr = libc::in6_addr {
        s6_addr: ip.octets(),
    };
    addr.sin6_scope_id = if is_link_local_v6(ip) { scope_id } else { 0 };

    if unsafe {
        libc::bind(
            fd,
            (&addr as *const libc::sockaddr_in6).cast::<libc::sockaddr>(),
            std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::listen(fd, 128) } != 0 {
        return Err(io::Error::last_os_error());
    }

    let std_listener = std::net::TcpListener::from(owned);
    std_listener.set_nonblocking(true)?;
    TcpListener::from_std(std_listener)
}

async fn bind_direct_tcp(address: &DirectAddress) -> io::Result<TcpListener> {
    if address.address.contains(':') {
        let ip = address
            .address
            .parse::<Ipv6Addr>()
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        #[cfg(unix)]
        {
            bind_ipv6_only(ip, address.index)
        }
        #[cfg(not(unix))]
        {
            let scope = if is_link_local_v6(ip) {
                address.index
            } else {
                0
            };
            TcpListener::bind(SocketAddr::V6(std::net::SocketAddrV6::new(
                ip, 0, 0, scope,
            )))
            .await
        }
    } else {
        let ip = address
            .address
            .parse::<Ipv4Addr>()
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
        TcpListener::bind(SocketAddr::V4(SocketAddrV4::new(ip, 0))).await
    }
}

// ---------------------------------------------------------------------------
// DirectLanManager & Private TLS 1.3 + WebSocket Listener
// ---------------------------------------------------------------------------

pub(crate) fn system_now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

#[derive(Clone)]
struct DirectCredentials {
    issuer: String,
    audience: String,
    account: String,
    keys: HashMap<String, [u8; 32]>,
}

enum RouteControl {
    Close {
        code: u16,
        reason: &'static str,
        lost: bool,
    },
    WakeOutbound,
}

struct ActiveRoute {
    id: u64,
    claims_kid: String,
    negotiated: Arc<AtomicBool>,
    ctrl_tx: mpsc::UnboundedSender<RouteControl>,
    outbound: Arc<Mutex<PeerOutboundQueue>>,
}

struct StagedCert {
    certificate: DirectCertificate,
    advertised_seq: Option<u64>,
}

struct ActiveListener {
    address: DirectAddress,
    origin: String,
    resolver: Arc<DynamicCertResolver>,
    stop_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl ActiveListener {
    fn close(&self) {
        let _ = self.stop_tx.send(true);
        self.task.abort();
    }

    fn rotate(&self, cert: &DirectCertificate) {
        self.resolver.rotate(Arc::clone(&cert.certified_key));
    }
}

struct DirectLanState {
    enabled: bool,
    authority: Option<DirectAuthority>,
    account: Option<String>,
    device_list: Option<DeviceList>,
    keys: Option<HashMap<String, [u8; 32]>>,
    requested_at_ms: Option<i64>,
    received_at_ms: Option<i64>,
    key_request_pending: bool,
    session: u64,
    next_scan_at_ms: Option<i64>,
    scanning: bool,
    scan_again: bool,
    current_cert: Option<DirectCertificate>,
    next_cert: Option<StagedCert>,
    listeners: HashMap<String, ActiveListener>,
    routes: HashMap<String, ActiveRoute>,
    total_sockets: usize,
    pending_sockets: usize,
    global_queue_bytes: usize,
    challenges: RateWindow,
    monitor_task: Option<JoinHandle<()>>,
    runner_stop: Option<watch::Sender<bool>>,
    runner_task: Option<JoinHandle<()>>,
    #[cfg(test)]
    skip_monitor_for_test: bool,
}

struct DirectLanInner {
    certificates: DirectCertificates,
    identity: DeviceIdentity,
    event_tx: mpsc::UnboundedSender<DirectLanEvent>,
    monotonic_origin: Instant,
    next_route_id: AtomicU64,
    state: Mutex<DirectLanState>,
}

impl DirectLanInner {
    fn monotonic_ms(&self) -> u64 {
        self.monotonic_origin.elapsed().as_millis() as u64
    }

    fn emit(&self, event: DirectLanEvent) {
        let _ = self.event_tx.send(event);
    }

    fn ready_from_state(&self, st: &DirectLanState, now_ms: i64) -> Option<DirectCredentials> {
        if !st.enabled {
            return None;
        }
        let auth = st.authority.as_ref()?;
        let keys = st.keys.as_ref().filter(|k| !k.is_empty())?;
        let received_at = st.received_at_ms?;
        if now_ms - received_at >= KEY_STALENESS_MS {
            return None;
        }
        if let Some(list) = &st.device_list {
            if list.frozen() || !list.is_active(&self.identity.device) {
                return None;
            }
        }
        let account = st
            .account
            .as_deref()
            .or_else(|| st.device_list.as_ref().map(DeviceList::account))?
            .to_owned();
        Some(DirectCredentials {
            issuer: auth.issuer.clone(),
            audience: auth.audience.clone(),
            account,
            keys: keys.clone(),
        })
    }

    fn ready_for_listener(&self, session: u64, now_ms: i64) -> Option<DirectCredentials> {
        let st = self.state.lock().unwrap();
        if st.session != session {
            return None;
        }
        #[cfg(not(test))]
        if st.monitor_task.is_none() {
            return None;
        }
        #[cfg(test)]
        if st.monitor_task.is_none() && !st.skip_monitor_for_test {
            return None;
        }
        let cert = st.current_cert.as_ref()?;
        if cert.expires_at <= now_ms {
            return None;
        }
        self.ready_from_state(&st, now_ms)
    }

    fn verify_client(
        &self,
        session: u64,
        device: &str,
        token: &str,
        now_ms: i64,
    ) -> Option<RelayAccessClaims> {
        let creds = self.ready_for_listener(session, now_ms)?;
        let claims = verify_relay_access_token(
            token,
            &creds.issuer,
            &creds.audience,
            &creds.keys,
            now_ms.div_euclid(1000),
        )?;
        let st = self.state.lock().unwrap();
        let list = st.device_list.as_ref()?;
        let enrolled = list.get(device)?;
        if claims.account != creds.account
            || claims.account != list.account()
            || claims.device != device
            || claims.role != "client"
            || list.frozen()
            || !list.is_active(device)
            || enrolled.role != DeviceRole::Client
            || b64u(&enrolled.sign) != claims.pub_b64
        {
            return None;
        }
        Some(claims)
    }

    fn is_route_still_active(
        &self,
        session: u64,
        route_id: u64,
        peer_device: &str,
        claims: &RelayAccessClaims,
        now_ms: i64,
    ) -> bool {
        let Some(creds) = self.ready_for_listener(session, now_ms) else {
            return false;
        };
        if now_ms >= claims.exp.saturating_mul(1000) || !creds.keys.contains_key(&claims.kid) {
            return false;
        }
        let st = self.state.lock().unwrap();
        let Some(route) = st.routes.get(peer_device) else {
            return false;
        };
        if route.id != route_id {
            return false;
        }
        let Some(list) = st.device_list.as_ref() else {
            return false;
        };
        !list.frozen()
            && list.is_active(peer_device)
            && list.get(peer_device).map(|d| d.role) == Some(DeviceRole::Client)
    }

    fn withdraw_locked(&self, st: &mut DirectLanState) -> bool {
        if st.listeners.is_empty() {
            return false;
        }
        for (_, listener) in st.listeners.drain() {
            listener.close();
        }
        true
    }

    fn withdraw_unassigned_locked(&self, st: &mut DirectLanState) -> bool {
        let mut to_remove = Vec::new();
        for (host, listener) in &st.listeners {
            if !address_still_assigned(&listener.address) {
                to_remove.push(host.clone());
            }
        }
        if to_remove.is_empty() {
            return false;
        }
        for host in to_remove {
            if let Some(listener) = st.listeners.remove(&host) {
                listener.close();
            }
        }
        true
    }

    fn stop_locked(&self, st: &mut DirectLanState) -> bool {
        if let Some(tx) = st.runner_stop.take() {
            let _ = tx.send(true);
        }
        if let Some(task) = st.runner_task.take() {
            task.abort();
        }
        if let Some(monitor) = st.monitor_task.take() {
            monitor.abort();
        }
        st.session = st.session.wrapping_add(1);
        st.key_request_pending = false;
        st.requested_at_ms = None;
        st.received_at_ms = None;
        st.keys = None;
        st.next_scan_at_ms = None;
        st.scanning = false;
        st.scan_again = false;
        let routes_to_close: Vec<mpsc::UnboundedSender<RouteControl>> = st
            .routes
            .values()
            .map(|r| r.ctrl_tx.clone())
            .collect();
        for tx in routes_to_close {
            let _ = tx.send(RouteControl::Close {
                code: 1001,
                reason: "going away",
                lost: true,
            });
        }
        self.withdraw_locked(st)
    }

    fn start_if_ready(self: &Arc<Self>) {
        {
            let mut st = self.state.lock().unwrap();
            if !st.enabled || st.authority.is_none() || st.runner_task.is_some() {
                return;
            }
            let now_ms = system_now_ms();
            // Request relay keys immediately on session start (matching `DirectLan.start() -> tick()`).
            st.key_request_pending = true;
            st.requested_at_ms = Some(now_ms);

            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let (stop_tx, stop_rx) = watch::channel(false);
                st.runner_stop = Some(stop_tx);
                let inner = Arc::clone(self);
                st.runner_task = Some(handle.spawn(async move {
                    inner.run_tick_loop(stop_rx).await;
                }));
            }
        }
        self.emit(DirectLanEvent::RequestRelayKeys);
    }

    async fn run_tick_loop(self: Arc<Self>, mut stop_rx: watch::Receiver<bool>) {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await; // initial tick already ran synchronously in start_if_ready

        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break;
                    }
                }
                _ = interval.tick() => {
                    self.tick();
                }
            }
        }
    }

    fn tick(self: &Arc<Self>) {
        let now_ms = system_now_ms();
        let mut emit_request_keys = false;
        let mut emit_publish = false;
        let mut trigger_scan = false;

        {
            let mut st = self.state.lock().unwrap();
            if st.authority.is_none() || !st.enabled {
                emit_publish = self.stop_locked(&mut st);
                drop(st);
                if emit_publish {
                    self.emit(DirectLanEvent::PublishDiscovery { force: false });
                }
                return;
            }

            let due_for_keys = st
                .requested_at_ms
                .is_none_or(|last| now_ms - last >= INTERVAL_MS);
            if due_for_keys {
                st.key_request_pending = true;
                st.requested_at_ms = Some(now_ms);
                emit_request_keys = true;
            }

            if self.ready_from_state(&st, now_ms).is_none() {
                emit_publish = self.withdraw_locked(&mut st);
            } else {
                #[cfg(test)]
                let skip_monitor = st.skip_monitor_for_test;
                #[cfg(not(test))]
                let skip_monitor = false;

                if !skip_monitor && st.monitor_task.is_none() {
                    st.monitor_task = self.spawn_interface_monitor();
                }
                if !skip_monitor && st.monitor_task.is_none() {
                    emit_publish = self.withdraw_locked(&mut st);
                } else if !skip_monitor
                    && st.next_scan_at_ms.is_none_or(|next| now_ms >= next)
                {
                    trigger_scan = true;
                }
            }
        }

        if emit_request_keys {
            self.emit(DirectLanEvent::RequestRelayKeys);
        }
        if emit_publish {
            self.emit(DirectLanEvent::PublishDiscovery { force: false });
        }
        if trigger_scan {
            self.trigger_scan();
        }
    }

    fn spawn_interface_monitor(self: &Arc<Self>) -> Option<JoinHandle<()>> {
        let (binary, args): (&str, &[&str]) = {
            #[cfg(target_os = "macos")]
            {
                ("/sbin/route", &["-n", "monitor"])
            }
            #[cfg(target_os = "linux")]
            {
                const IP_BINS: &[&str] = &["/usr/sbin/ip", "/usr/bin/ip", "/sbin/ip", "/bin/ip"];
                let bin = find_static_binary(IP_BINS)?;
                (bin, &["monitor", "link", "address"])
            }
            #[cfg(not(any(target_os = "macos", target_os = "linux")))]
            {
                return None;
            }
        };

        let handle = tokio::runtime::Handle::try_current().ok()?;
        let mut cmd = tokio::process::Command::new(binary);
        cmd.args(args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = cmd.spawn().ok()?;
        let mut stdout = child.stdout.take()?;

        let inner = Arc::clone(self);
        Some(handle.spawn(async move {
            let mut buf = [0u8; 4096];
            loop {
                match stdout.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let published = {
                            let mut st = inner.state.lock().unwrap();
                            inner.withdraw_unassigned_locked(&mut st)
                        };
                        if published {
                            inner.emit(DirectLanEvent::PublishDiscovery { force: false });
                        }
                        inner.trigger_scan();
                    }
                }
            }
            let _ = child.kill().await;
            let published = {
                let mut st = inner.state.lock().unwrap();
                st.monitor_task = None;
                st.next_scan_at_ms = None;
                st.session = st.session.wrapping_add(1);
                inner.withdraw_locked(&mut st)
            };
            if published {
                inner.emit(DirectLanEvent::PublishDiscovery { force: false });
            }
        }))
    }

    fn trigger_scan(self: &Arc<Self>) {
        let session = {
            let mut st = self.state.lock().unwrap();
            let now_ms = system_now_ms();
            #[cfg(test)]
            if st.skip_monitor_for_test {
                return;
            }
            if st.monitor_task.is_none() || self.ready_from_state(&st, now_ms).is_none() {
                return;
            }
            if st.scanning {
                st.scan_again = true;
                return;
            }
            st.scanning = true;
            st.next_scan_at_ms = Some(now_ms + INTERVAL_MS);
            st.session
        };

        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            let mut st = self.state.lock().unwrap();
            st.scanning = false;
            return;
        };

        let inner = Arc::clone(self);
        handle.spawn(async move {
            let result = inner.reconcile(session).await;
            if result.is_err() {
                let published = {
                    let mut st = inner.state.lock().unwrap();
                    if st.session == session {
                        inner.withdraw_locked(&mut st)
                    } else {
                        false
                    }
                };
                if published {
                    inner.emit(DirectLanEvent::PublishDiscovery { force: false });
                }
            }
            let run_again = {
                let mut st = inner.state.lock().unwrap();
                st.scanning = false;
                let again = st.scan_again;
                st.scan_again = false;
                again
            };
            if run_again {
                inner.trigger_scan();
            }
        });
    }

    fn session_is_live(&self, session: u64) -> bool {
        let st = self.state.lock().unwrap();
        let now_ms = system_now_ms();
        st.session == session
            && st.monitor_task.is_some()
            && self.ready_from_state(&st, now_ms).is_some()
    }

    async fn reconcile(self: &Arc<Self>, session: u64) -> Result<(), DirectLanError> {
        let addresses = discover_direct_addresses().await;
        if !self.session_is_live(session) {
            return Ok(());
        }

        let removed_any = {
            let mut st = self.state.lock().unwrap();
            let mut remove_hosts = Vec::new();
            for (host, row) in &st.listeners {
                if !addresses
                    .iter()
                    .any(|a| a.host == *host && a.index == row.address.index)
                {
                    remove_hosts.push(host.clone());
                }
            }
            let changed = !remove_hosts.is_empty();
            for host in remove_hosts {
                if let Some(listener) = st.listeners.remove(&host) {
                    listener.close();
                }
            }
            changed
        };
        if removed_any {
            self.emit(DirectLanEvent::PublishDiscovery { force: false });
        }
        if addresses.is_empty() {
            return Ok(());
        }

        // Ensure current certificate exists and stage renewal within 30 days of expiry.
        let mut changed = false;
        let (has_current, needs_renewal) = {
            let mut st = self.state.lock().unwrap();
            if st.current_cert.is_none() {
                if let Some(existing) = self.certificates.read(false)? {
                    st.current_cert = Some(existing);
                }
            }
            let now_ms = system_now_ms();
            let has_cur = st.current_cert.is_some();
            let renew = st.next_cert.is_none()
                && st
                    .current_cert
                    .as_ref()
                    .is_some_and(|c| c.expires_at - now_ms < CERTIFICATE_RENEWAL_MS);
            (has_cur, renew)
        };

        if !has_current {
            let now_ms = system_now_ms();
            let issued = match self.certificates.read(true)? {
                Some(staged) if staged.expires_at > now_ms => staged,
                _ => self.certificates.stage().await?,
            };
            self.certificates.promote()?;
            let mut st = self.state.lock().unwrap();
            st.current_cert = Some(issued);
        } else if needs_renewal {
            let now_ms = system_now_ms();
            let cert = match self.certificates.read(true)? {
                Some(staged) if staged.expires_at > now_ms => staged,
                _ => self.certificates.stage().await?,
            };
            if self.session_is_live(session) {
                let mut st = self.state.lock().unwrap();
                if st.session == session && st.next_cert.is_none() {
                    st.next_cert = Some(StagedCert {
                        certificate: cert,
                        advertised_seq: None,
                    });
                    changed = true;
                }
            }
        }

        if !self.session_is_live(session) {
            return Ok(());
        }

        let current_cert = {
            let st = self.state.lock().unwrap();
            st.current_cert.clone()
        };
        let Some(certificate) = current_cert else {
            return Ok(());
        };

        for address in addresses {
            let already_bound = {
                let st = self.state.lock().unwrap();
                st.listeners.contains_key(&address.host)
            };
            if already_bound {
                continue;
            }
            let Ok(listener) = self
                .start_listener(address.clone(), certificate.clone(), session, false)
                .await
            else {
                continue;
            };
            if !self.session_is_live(session) || !address_still_assigned(&address) {
                listener.close();
                continue;
            }
            let mut st = self.state.lock().unwrap();
            if st.session != session || st.listeners.contains_key(&address.host) {
                listener.close();
                continue;
            }
            st.listeners.insert(address.host.clone(), listener);
            changed = true;
        }

        if changed && self.session_is_live(session) {
            self.emit(DirectLanEvent::PublishDiscovery { force: false });
        }
        Ok(())
    }

    async fn start_listener(
        self: &Arc<Self>,
        address: DirectAddress,
        certificate: DirectCertificate,
        session: u64,
        fixture_loopback: bool,
    ) -> Result<ActiveListener, DirectLanError> {
        let resolver = Arc::new(DynamicCertResolver::new(Arc::clone(
            &certificate.certified_key,
        )));
        let provider = Arc::new(ring_crypto_provider());
        let tls_config = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| DirectLanError::Tls(e.to_string()))?
            .with_no_client_auth()
            .with_cert_resolver(resolver.clone());
        let tls_acceptor = TlsAcceptor::from(Arc::new(tls_config));

        let tcp_listener = bind_direct_tcp(&address).await?;
        let port = tcp_listener.local_addr()?.port();
        let origin = if address.address.contains(':') {
            format!("wss://[{}]:{port}", address.address)
        } else {
            format!("wss://{}:{port}", address.address)
        };

        let (stop_tx, mut stop_rx) = watch::channel(false);
        let inner = Arc::clone(self);
        let addr_clone = address.clone();
        let origin_clone = origin.clone();

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    accepted = tcp_listener.accept() => {
                        match accepted {
                            Ok((stream, peer_addr)) => {
                                let Ok(local_addr) = stream.local_addr() else {
                                    continue;
                                };
                                let inner_conn = Arc::clone(&inner);
                                let acceptor = tls_acceptor.clone();
                                let addr_ref = addr_clone.clone();
                                let origin_ref = origin_clone.clone();
                                let stop_conn = stop_rx.clone();
                                tokio::spawn(async move {
                                    inner_conn
                                        .handle_tcp_connection(
                                            stream,
                                            local_addr,
                                            peer_addr,
                                            acceptor,
                                            addr_ref,
                                            origin_ref,
                                            session,
                                            fixture_loopback,
                                            stop_conn,
                                        )
                                        .await;
                                });
                            }
                            Err(err) => {
                                debug!(error = %err, "private direct listener accept error");
                            }
                        }
                    }
                }
            }
        });

        Ok(ActiveListener {
            address,
            origin,
            resolver,
            stop_tx,
            task,
        })
    }

    fn valid_endpoints(
        local_addr: SocketAddr,
        peer_addr: SocketAddr,
        expected: &DirectAddress,
        fixture_loopback: bool,
    ) -> bool {
        if fixture_loopback {
            return local_addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST)
                && peer_addr.ip() == IpAddr::V4(Ipv4Addr::LOCALHOST);
        }
        if !socket_address_matches(local_addr, expected) {
            return false;
        }
        let Some(peer_canonical) = canonical_private_address(&peer_addr.ip().to_string()) else {
            return false;
        };
        !is_tailscale_ipv4(&peer_canonical) || is_tailscale_ipv4(&expected.address)
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_tcp_connection(
        self: Arc<Self>,
        stream: TcpStream,
        local_addr: SocketAddr,
        peer_addr: SocketAddr,
        tls_acceptor: TlsAcceptor,
        expected_addr: DirectAddress,
        origin: String,
        session: u64,
        fixture_loopback: bool,
        mut listener_stop: watch::Receiver<bool>,
    ) {
        if *listener_stop.borrow() {
            return;
        }
        let now_ms = system_now_ms();
        if self.ready_for_listener(session, now_ms).is_none()
            || !Self::valid_endpoints(local_addr, peer_addr, &expected_addr, fixture_loopback)
        {
            return;
        }

        // Enforce socket limits BEFORE TLS handshake.
        {
            let mut st = self.state.lock().unwrap();
            if st.total_sockets >= SOCKET_LIMIT || st.pending_sockets >= PENDING_LIMIT {
                return;
            }
            st.total_sockets += 1;
            st.pending_sockets += 1;
        }

        let mut admission = AdmissionGuard {
            inner: Arc::clone(&self),
            pending: true,
        };

        let connect_instant = Instant::now();
        let hello_timeout = Duration::from_millis(HELLO_MS);

        // TLS 1.3 handshake bounded by HELLO_MS (5s) and listener stop.
        let tls_result = tokio::select! {
            _ = listener_stop.changed() => return,
            res = tokio::time::timeout(hello_timeout, tls_acceptor.accept(stream)) => res,
        };
        let Ok(Ok(mut tls_stream)) = tls_result else {
            return;
        };

        if self.ready_for_listener(session, system_now_ms()).is_none()
            || !Self::valid_endpoints(local_addr, peer_addr, &expected_addr, fixture_loopback)
        {
            return;
        }

        // Read HTTP request header (<= 4096 bytes) within remaining HELLO_MS window.
        let Some(remaining_http) = hello_timeout.checked_sub(connect_instant.elapsed()) else {
            return;
        };
        let header_check = tokio::select! {
            _ = listener_stop.changed() => return,
            res = tokio::time::timeout(remaining_http, read_and_check_http_upgrade(&mut tls_stream)) => res,
        };
        let prefix_bytes = match header_check {
            Ok(HttpUpgradeCheck::ValidWsUpgrade(bytes)) => bytes,
            Ok(HttpUpgradeCheck::NotFound) => {
                let _ = tls_stream
                    .write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    .await;
                let _ = tls_stream.shutdown().await;
                return;
            }
            Ok(HttpUpgradeCheck::Invalid) | Err(_) => return,
        };

        if self.ready_for_listener(session, system_now_ms()).is_none()
            || !Self::valid_endpoints(local_addr, peer_addr, &expected_addr, fixture_loopback)
        {
            return;
        }

        let mut ws_config = WebSocketConfig::default();
        ws_config.max_message_size = Some(MAX_DIRECT_BYTES);
        ws_config.max_frame_size = Some(MAX_DIRECT_BYTES);

        let prefixed = PrefixedStream {
            prefix: Cursor::new(prefix_bytes),
            inner: tls_stream,
        };
        let callback = |req: &Request, response: Response| -> Result<Response, ErrorResponse> {
            if req.uri().to_string() != "/ws" {
                let resp = Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .header("Connection", "close")
                    .body(None)
                    .expect("valid 404 response");
                return Err(resp);
            }
            Ok(response)
        };
        let Some(remaining_ws) = hello_timeout.checked_sub(connect_instant.elapsed()) else {
            return;
        };
        let ws_result = tokio::select! {
            _ = listener_stop.changed() => return,
            res = tokio::time::timeout(
                remaining_ws,
                tokio_tungstenite::accept_hdr_async_with_config(prefixed, callback, Some(ws_config)),
            ) => res,
        };
        let Ok(Ok(ws_stream)) = ws_result else {
            return;
        };

        let remote_ip = peer_addr.ip().to_string();
        self.handle_ws_session(
            ws_stream,
            remote_ip,
            origin,
            session,
            &mut admission,
            listener_stop,
        )
        .await;
    }

    async fn handle_ws_session<S>(
        &self,
        ws_stream: tokio_tungstenite::WebSocketStream<S>,
        remote_ip: String,
        origin: String,
        session: u64,
        admission: &mut AdmissionGuard,
        mut listener_stop: watch::Receiver<bool>,
    ) where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        let (mut ws_tx, mut ws_rx) = ws_stream.split();
        let connected_ms = system_now_ms();
        let connected_instant = Instant::now();

        struct HelloState {
            device: String,
            nonce: String,
            at: i64,
        }

        struct AuthState {
            route_id: u64,
            peer_device: String,
            claims: RelayAccessClaims,
            negotiated: Arc<AtomicBool>,
            outbound: Arc<Mutex<PeerOutboundQueue>>,
        }

        let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<RouteControl>();
        let mut hello: Option<HelloState> = None;
        let mut auth: Option<AuthState> = None;
        let mut close_lost = true;

        let handshake_sleep = tokio::time::sleep(Duration::from_millis(HELLO_MS));
        tokio::pin!(handshake_sleep);
        let expiry_sleep = tokio::time::sleep(Duration::from_secs(86_400));
        tokio::pin!(expiry_sleep);
        let outbound_sleep = tokio::time::sleep(Duration::from_secs(86_400));
        tokio::pin!(outbound_sleep);

        async fn send_close<W>(
            ws_tx: &mut futures_util::stream::SplitSink<
                tokio_tungstenite::WebSocketStream<W>,
                Message,
            >,
            code: u16,
            reason: &'static str,
        ) where
            W: AsyncRead + AsyncWrite + Unpin,
        {
            let _ = ws_tx
                .send(Message::Close(Some(CloseFrame {
                    code: CloseCode::from(code),
                    reason: reason.into(),
                })))
                .await;
            let _ = ws_tx.close().await;
        }

        async fn send_json<W>(
            ws_tx: &mut futures_util::stream::SplitSink<
                tokio_tungstenite::WebSocketStream<W>,
                Message,
            >,
            value: Value,
        ) -> bool
        where
            W: AsyncRead + AsyncWrite + Unpin,
        {
            match serde_json::to_string(&value) {
                Ok(text) => ws_tx.send(Message::Text(text.into())).await.is_ok(),
                Err(_) => false,
            }
        }

        loop {
            // Compute outbound timer if authenticated & negotiated.
            let has_outbound_timer = if let Some(ref a) = auth {
                if let Some(target_ms) = a.outbound.lock().unwrap().next_timer_ms() {
                    let wait_ms = (target_ms - system_now_ms()).max(0) as u64;
                    outbound_sleep
                        .as_mut()
                        .reset(tokio::time::Instant::now() + Duration::from_millis(wait_ms));
                    true
                } else {
                    false
                }
            } else {
                false
            };

            let is_authenticated = auth.is_some();

            tokio::select! {
                _ = listener_stop.changed() => {
                    if *listener_stop.borrow() {
                        send_close(&mut ws_tx, 1001, "going away").await;
                        break;
                    }
                }
                _ = &mut handshake_sleep, if !is_authenticated => {
                    if hello.is_none() {
                        send_close(&mut ws_tx, 1008, "hello timeout").await;
                    } else {
                        send_close(&mut ws_tx, 4401, "handshake timeout").await;
                    }
                    break;
                }
                _ = &mut expiry_sleep, if is_authenticated => {
                    send_close(&mut ws_tx, 4401, "expired").await;
                    break;
                }
                _ = &mut outbound_sleep, if has_outbound_timer => {
                    if let Some(ref a) = auth {
                        let next_text = {
                            let mut st = self.state.lock().unwrap();
                            let mut q = a.outbound.lock().unwrap();
                            q.next_to_send(system_now_ms(), &mut st.global_queue_bytes)
                        };
                        match next_text {
                            Ok(Some(text)) => {
                                if ws_tx.send(Message::Text(text.into())).await.is_err() {
                                    break;
                                }
                            }
                            Ok(None) | Err(()) => {}
                        }
                    }
                }
                ctrl = ctrl_rx.recv() => {
                    match ctrl {
                        Some(RouteControl::Close { code, reason, lost }) => {
                            close_lost = lost;
                            send_close(&mut ws_tx, code, reason).await;
                            break;
                        }
                        Some(RouteControl::WakeOutbound) => {
                            if let Some(ref a) = auth {
                                let next_text = {
                                    let mut st = self.state.lock().unwrap();
                                    let mut q = a.outbound.lock().unwrap();
                                    q.next_to_send(system_now_ms(), &mut st.global_queue_bytes)
                                };
                                match next_text {
                                    Ok(Some(text)) => {
                                        if ws_tx.send(Message::Text(text.into())).await.is_err() {
                                            break;
                                        }
                                    }
                                    Ok(None) | Err(()) => {}
                                }
                            }
                        }
                        None => break,
                    }
                }
                incoming = ws_rx.next() => {
                    let Some(frame) = incoming else {
                        break;
                    };
                    let msg = match frame {
                        Ok(m) => m,
                        Err(_) => break,
                    };
                    match msg {
                        Message::Ping(payload) => {
                            if ws_tx.send(Message::Pong(payload)).await.is_err() {
                                break;
                            }
                        }
                        Message::Pong(_) => {}
                        Message::Close(_) => break,
                        Message::Binary(_) => {
                            send_close(&mut ws_tx, 1003, "text required").await;
                            break;
                        }
                        Message::Frame(_) => {}
                        Message::Text(text) => {
                            let raw_str = text.as_str();
                            if raw_str.len() > MAX_DIRECT_BYTES {
                                send_close(&mut ws_tx, 1009, "message too big").await;
                                break;
                            }
                            let Ok(value) = serde_json::from_str::<Value>(raw_str) else {
                                send_close(&mut ws_tx, 1003, "invalid JSON").await;
                                break;
                            };
                            if !value.is_object() {
                                send_close(&mut ws_tx, 1003, "invalid JSON").await;
                                break;
                            }

                            let now_ms = system_now_ms();

                            if auth.is_none() {
                                if hello.is_none() {
                                    let Some(creds) = self.ready_for_listener(session, now_ms) else {
                                        send_close(&mut ws_tx, 4401, "unauthorized").await;
                                        break;
                                    };
                                    let valid_hello = is_frame(&value, "hello", &["mode", "account", "device", "machine"])
                                        && value.get("mode").and_then(Value::as_str) == Some("device")
                                        && value.get("account").and_then(Value::as_str) == Some(creds.account.as_str())
                                        && value.get("machine").and_then(Value::as_str) == Some(self.identity.device.as_str())
                                        && value.get("device").and_then(Value::as_str).is_some_and(is_device_id)
                                        && (now_ms - connected_ms) < HELLO_MS as i64;
                                    if !valid_hello {
                                        send_close(&mut ws_tx, 4401, "unauthorized").await;
                                        break;
                                    }
                                    let allowed = {
                                        let mut st = self.state.lock().unwrap();
                                        st.challenges.take(&remote_ip, self.monotonic_ms())
                                    };
                                    if !allowed {
                                        let _ = send_json(&mut ws_tx, json!({
                                            "v": PROTOCOL_VERSION,
                                            "t": "error",
                                            "code": "rate_limited",
                                        })).await;
                                        send_close(&mut ws_tx, 1013, "challenge rate limit").await;
                                        break;
                                    }
                                    let peer_dev = value["device"].as_str().unwrap().to_owned();
                                    let nonce = b64u(&random_bytes::<32>());
                                    let at = now_ms;
                                    hello = Some(HelloState {
                                        device: peer_dev,
                                        nonce: nonce.clone(),
                                        at,
                                    });
                                    let rem_ms = AUTH_MS.saturating_sub(connected_instant.elapsed().as_millis() as u64);
                                    handshake_sleep
                                        .as_mut()
                                        .reset(tokio::time::Instant::now() + Duration::from_millis(rem_ms));
                                    if !send_json(&mut ws_tx, json!({
                                        "v": PROTOCOL_VERSION,
                                        "t": "challenge",
                                        "machine": self.identity.device,
                                        "origin": origin,
                                        "nonce": nonce,
                                        "at": at,
                                    })).await {
                                        send_close(&mut ws_tx, 1013, "backpressure").await;
                                        break;
                                    }
                                    continue;
                                }

                                // Expect `auth` frame
                                let h = hello.as_ref().unwrap();
                                let valid_shape = is_frame(&value, "auth", &["token", "sig"])
                                    && (now_ms - connected_ms) < AUTH_MS as i64
                                    && (now_ms - h.at).abs() <= 5_000;
                                let token_opt = value.get("token").and_then(Value::as_str);
                                let sig_opt = value.get("sig").and_then(Value::as_str);
                                let auth_ok = if let (true, Some(token), Some(sig_str)) =
                                    (valid_shape, token_opt, sig_opt)
                                {
                                    match (
                                        self.verify_client(session, &h.device, token, now_ms),
                                        from_b64u_fixed::<64>(sig_str),
                                    ) {
                                        (Some(claims), Ok(sig_bytes)) => {
                                            match machine_direct_auth_digest(
                                                &claims.account,
                                                &h.device,
                                                &self.identity.device,
                                                &origin,
                                                &h.nonce,
                                                h.at,
                                            ) {
                                                Ok(digest) if ed25519_verify(&claims.public_key, &digest, &sig_bytes) => {
                                                    Some(claims)
                                                }
                                                _ => None,
                                            }
                                        }
                                        _ => None,
                                    }
                                } else {
                                    None
                                };
                                let Some(claims) = auth_ok else {
                                    send_close(&mut ws_tx, 4401, "unauthorized").await;
                                    break;
                                };

                                let peer_device = h.device.clone();
                                let route_id = self.next_route_id.fetch_add(1, Ordering::Relaxed) + 1;
                                let negotiated = Arc::new(AtomicBool::new(false));
                                let outbound = Arc::new(Mutex::new(PeerOutboundQueue::new()));

                                let replaced_prev = {
                                    let mut st = self.state.lock().unwrap();
                                    let prev = st.routes.remove(&peer_device);
                                    st.routes.insert(
                                        peer_device.clone(),
                                        ActiveRoute {
                                            id: route_id,
                                            claims_kid: claims.kid.clone(),
                                            negotiated: Arc::clone(&negotiated),
                                            ctrl_tx: ctrl_tx.clone(),
                                            outbound: Arc::clone(&outbound),
                                        },
                                    );
                                    prev
                                };
                                if let Some(prev) = replaced_prev {
                                    let _ = prev.ctrl_tx.send(RouteControl::Close {
                                        code: 4409,
                                        reason: "replaced",
                                        lost: true,
                                    });
                                    self.emit(DirectLanEvent::RouteClosed {
                                        peer_device: peer_device.clone(),
                                        lost: true,
                                    });
                                }

                                admission.mark_authenticated();
                                let exp_wait_ms = (claims.exp.saturating_mul(1000) - now_ms).max(0) as u64;
                                expiry_sleep
                                    .as_mut()
                                    .reset(tokio::time::Instant::now() + Duration::from_millis(exp_wait_ms));
                                auth = Some(AuthState {
                                    route_id,
                                    peer_device,
                                    claims,
                                    negotiated,
                                    outbound,
                                });

                                if !send_json(&mut ws_tx, json!({
                                    "v": PROTOCOL_VERSION,
                                    "t": "welcome",
                                })).await {
                                    send_close(&mut ws_tx, 1013, "backpressure").await;
                                    break;
                                }
                                continue;
                            }

                            // Steady state (authenticated)
                            let a = auth.as_mut().unwrap();
                            if !self.is_route_still_active(session, a.route_id, &a.peer_device, &a.claims, now_ms) {
                                send_close(&mut ws_tx, 4401, "unauthorized").await;
                                break;
                            }

                            if is_frame(&value, "relay_refresh", &["token"]) {
                                let refreshed = value
                                    .get("token")
                                    .and_then(Value::as_str)
                                    .and_then(|tok| self.verify_client(session, &a.peer_device, tok, now_ms))
                                    .filter(|c| c.exp > a.claims.exp && c.pub_b64 == a.claims.pub_b64);
                                let Some(new_claims) = refreshed else {
                                    send_close(&mut ws_tx, 4401, "unauthorized").await;
                                    break;
                                };
                                {
                                    let mut st = self.state.lock().unwrap();
                                    if let Some(route) = st.routes.get_mut(&a.peer_device) {
                                        if route.id == a.route_id {
                                            route.claims_kid = new_claims.kid.clone();
                                        }
                                    }
                                }
                                let new_exp = new_claims.exp;
                                a.claims = new_claims;
                                let exp_wait_ms = (new_exp.saturating_mul(1000) - now_ms).max(0) as u64;
                                expiry_sleep
                                    .as_mut()
                                    .reset(tokio::time::Instant::now() + Duration::from_millis(exp_wait_ms));
                                if !send_json(&mut ws_tx, json!({
                                    "v": PROTOCOL_VERSION,
                                    "t": "relay_refreshed",
                                    "exp": new_exp,
                                })).await {
                                    send_close(&mut ws_tx, 1013, "backpressure").await;
                                    break;
                                }
                                continue;
                            }

                            if is_frame(&value, "direct_flow", &["version"])
                                && value.get("version").and_then(Value::as_u64) == Some(DIRECT_FLOW_VERSION)
                            {
                                a.negotiated.store(true, Ordering::Release);
                                if !send_json(&mut ws_tx, json!({
                                    "v": PROTOCOL_VERSION,
                                    "t": "direct_flow_ready",
                                    "version": DIRECT_FLOW_VERSION,
                                })).await {
                                    send_close(&mut ws_tx, 1013, "backpressure").await;
                                    break;
                                }
                                continue;
                            }

                            let negotiated = a.negotiated.load(Ordering::Acquire);
                            if negotiated {
                                let (consumed, next_outbound) = {
                                    let mut st = self.state.lock().unwrap();
                                    let mut q = a.outbound.lock().unwrap();
                                    if q.handle_reply(&value, now_ms, &mut st.global_queue_bytes) {
                                        let next = q
                                            .next_to_send(now_ms, &mut st.global_queue_bytes)
                                            .ok()
                                            .flatten();
                                        (true, next)
                                    } else {
                                        (false, None)
                                    }
                                };
                                if consumed {
                                    if let Some(next_text) = next_outbound {
                                        if ws_tx.send(Message::Text(next_text.into())).await.is_err() {
                                            break;
                                        }
                                    }
                                    continue;
                                }
                            }

                            // Otherwise must be a valid `device_direct` frame on a negotiated link.
                            let cmd_id = if negotiated && is_frame(&value, "device_direct", &["cmd"]) {
                                parse_command_envelope(&value["cmd"]).ok().and_then(|cmd| {
                                    if cmd.from == a.peer_device
                                        && cmd.to == self.identity.device
                                        && (is_direct_id(&cmd.id) || is_terminal_envelope_id(&cmd.id))
                                    {
                                        Some(cmd.id)
                                    } else {
                                        None
                                    }
                                })
                            } else {
                                None
                            };
                            let Some(cmd_id) = cmd_id else {
                                send_close(&mut ws_tx, 1008, "invalid frame").await;
                                break;
                            };

                            if self.event_tx.is_closed() {
                                let _ = send_json(&mut ws_tx, json!({
                                    "v": PROTOCOL_VERSION,
                                    "t": "error",
                                    "code": "busy",
                                    "id": cmd_id,
                                    "retryAfterMs": 100,
                                })).await;
                                continue;
                            }

                            if !send_json(&mut ws_tx, json!({
                                "v": PROTOCOL_VERSION,
                                "t": "forwarded",
                                "id": cmd_id,
                            })).await {
                                send_close(&mut ws_tx, 1013, "backpressure").await;
                                break;
                            }

                            self.emit(DirectLanEvent::InboundDirect {
                                peer_device: a.peer_device.clone(),
                                raw: raw_str.to_owned(),
                                value,
                            });
                        }
                    }
                }
            }
        }

        // Cleanup registered route and release outbound queue budget.
        if let Some(a) = auth {
            let should_emit_closed = {
                let mut st = self.state.lock().unwrap();
                a.outbound.lock().unwrap().clear(&mut st.global_queue_bytes);
                let matches = st
                    .routes
                    .get(&a.peer_device)
                    .is_some_and(|r| r.id == a.route_id);
                if matches {
                    st.routes.remove(&a.peer_device);
                    true
                } else {
                    false
                }
            };
            if should_emit_closed {
                self.emit(DirectLanEvent::RouteClosed {
                    peer_device: a.peer_device,
                    lost: close_lost,
                });
            }
        }
    }
}

pub(crate) fn ring_crypto_provider() -> rustls::crypto::CryptoProvider {
    #[allow(deprecated)]
    {
        rustls::crypto::ring::default_provider()
    }
}

struct AdmissionGuard {
    inner: Arc<DirectLanInner>,
    pending: bool,
}

impl AdmissionGuard {
    fn mark_authenticated(&mut self) {
        if self.pending {
            self.pending = false;
            let mut st = self.inner.state.lock().unwrap();
            st.pending_sockets = st.pending_sockets.saturating_sub(1);
        }
    }
}

impl Drop for AdmissionGuard {
    fn drop(&mut self) {
        let mut st = self.inner.state.lock().unwrap();
        st.total_sockets = st.total_sockets.saturating_sub(1);
        if self.pending {
            st.pending_sockets = st.pending_sockets.saturating_sub(1);
        }
    }
}

/// Manages private LAN & Tailscale TLS 1.3 + WebSocket direct transport listeners,
/// certificate rotation, relay signing key verification, and live peer routes.
pub struct DirectLanManager {
    inner: Arc<DirectLanInner>,
}

impl DirectLanManager {
    pub fn new(
        home: impl Into<PathBuf>,
        identity: DeviceIdentity,
        enabled: bool,
        event_tx: mpsc::UnboundedSender<DirectLanEvent>,
    ) -> Arc<Self> {
        let inner = Arc::new(DirectLanInner {
            certificates: DirectCertificates::new(home),
            identity,
            event_tx,
            monotonic_origin: Instant::now(),
            next_route_id: AtomicU64::new(0),
            state: Mutex::new(DirectLanState {
                enabled,
                authority: None,
                account: None,
                device_list: None,
                keys: None,
                requested_at_ms: None,
                received_at_ms: None,
                key_request_pending: false,
                session: 0,
                next_scan_at_ms: None,
                scanning: false,
                scan_again: false,
                current_cert: None,
                next_cert: None,
                listeners: HashMap::new(),
                routes: HashMap::new(),
                total_sockets: 0,
                pending_sockets: 0,
                global_queue_bytes: 0,
                challenges: RateWindow::new(64, 1024),
                monitor_task: None,
                runner_stop: None,
                runner_task: None,
                #[cfg(test)]
                skip_monitor_for_test: false,
            }),
        });
        Arc::new(Self { inner })
    }

    pub fn set_enabled(&self, enabled: bool) {
        let (changed, should_start) = {
            let mut st = self.inner.state.lock().unwrap();
            if st.enabled == enabled {
                return;
            }
            st.enabled = enabled;
            if !enabled {
                self.inner.stop_locked(&mut st);
                (true, false)
            } else {
                (true, st.authority.is_some())
            }
        };
        if should_start {
            self.inner.start_if_ready();
        }
        if changed {
            self.inner
                .emit(DirectLanEvent::PublishDiscovery { force: false });
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.inner.state.lock().unwrap().enabled
    }

    pub fn set_authority(&self, authority: Option<DirectAuthority>, account: Option<String>) {
        let (published, should_start) = {
            let mut st = self.inner.state.lock().unwrap();
            let authority_changed = st.authority != authority || st.account != account;
            let mut pub_needed = false;
            if authority.is_none() || (authority_changed && st.runner_task.is_some()) {
                pub_needed = self.inner.stop_locked(&mut st);
            }
            st.authority = authority.clone();
            if account.is_some() || authority.is_none() {
                st.account = account;
            }
            let start = st.enabled && st.authority.is_some();
            (pub_needed, start)
        };
        if published {
            self.inner
                .emit(DirectLanEvent::PublishDiscovery { force: false });
        }
        if should_start {
            self.inner.start_if_ready();
        }
    }

    pub fn update_device_list(&self, list: &DeviceList) {
        let (routes_to_revoke, withdrawn) = {
            let mut st = self.inner.state.lock().unwrap();
            if st.account.is_none() {
                st.account = Some(list.account().to_owned());
            }
            st.device_list = Some(list.clone());

            let machine_invalid = list.frozen() || !list.is_active(&self.inner.identity.device);
            let mut revoke = Vec::new();
            for (peer, route) in &st.routes {
                let peer_ok = !machine_invalid
                    && list.is_active(peer)
                    && list.get(peer).map(|d| d.role) == Some(DeviceRole::Client);
                if !peer_ok {
                    revoke.push(route.ctrl_tx.clone());
                }
            }
            let withdrew = if machine_invalid {
                self.inner.withdraw_locked(&mut st)
            } else {
                false
            };
            (revoke, withdrew)
        };

        for tx in routes_to_revoke {
            let _ = tx.send(RouteControl::Close {
                code: 4401,
                reason: "revoked",
                lost: true,
            });
        }
        if withdrawn {
            self.inner
                .emit(DirectLanEvent::PublishDiscovery { force: false });
        }
    }

    pub fn receive_keys(&self, msg: &Value) {
        let (routes_to_close, should_scan) = {
            let mut st = self.inner.state.lock().unwrap();
            if !st.key_request_pending || st.authority.is_none() || !st.enabled {
                return;
            }
            st.key_request_pending = false;
            let Some(keys) = relay_verification_keys(msg) else {
                return;
            };
            if let Some(existing) = &st.keys {
                for (kid, old_pub) in existing {
                    if let Some(new_pub) = keys.get(kid) {
                        if new_pub != old_pub {
                            return;
                        }
                    }
                }
            }
            let mut close_list = Vec::new();
            for route in st.routes.values() {
                if !keys.contains_key(&route.claims_kid) {
                    close_list.push(route.ctrl_tx.clone());
                }
            }
            st.keys = Some(keys);
            let now_ms = system_now_ms();
            st.received_at_ms = Some(now_ms);
            #[cfg(test)]
            let skip_monitor = st.skip_monitor_for_test;
            #[cfg(not(test))]
            let skip_monitor = false;
            if !skip_monitor
                && st.monitor_task.is_none()
                && self.inner.ready_from_state(&st, now_ms).is_some()
            {
                st.monitor_task = self.inner.spawn_interface_monitor();
            }
            (close_list, true)
        };

        for tx in routes_to_close {
            let _ = tx.send(RouteControl::Close {
                code: 4401,
                reason: "signing key removed",
                lost: true,
            });
        }
        if should_scan {
            self.inner.trigger_scan();
        }
    }

    pub fn on_disc_advertised(&self, seq: u64, lan: &DirectLanInventory) {
        let mut st = self.inner.state.lock().unwrap();
        if let Some(next) = st.next_cert.as_mut() {
            if lan
                .endpoints
                .iter()
                .any(|ep| ep.spki_sha256 == next.certificate.pin)
            {
                next.advertised_seq = Some(seq);
            }
        }
    }

    pub fn on_disc_stored(&self, seq: u64) {
        let (force_publish, withdrew) = {
            let mut st = self.inner.state.lock().unwrap();
            let now_ms = system_now_ms();
            let ready = self.inner.ready_from_state(&st, now_ms).is_some();
            let matches = st
                .next_cert
                .as_ref()
                .is_some_and(|next| next.advertised_seq == Some(seq));
            if !ready || !matches {
                return;
            }
            let next = st.next_cert.take().unwrap();
            match self.inner.certificates.promote() {
                Ok(()) => {
                    for listener in st.listeners.values() {
                        listener.rotate(&next.certificate);
                    }
                    st.current_cert = Some(next.certificate);
                    (true, false)
                }
                Err(err) => {
                    warn!(error = %err, "failed to promote rotated private TLS certificate");
                    st.current_cert = None;
                    let w = self.inner.withdraw_locked(&mut st);
                    (false, w)
                }
            }
        };

        if force_publish {
            self.inner
                .emit(DirectLanEvent::PublishDiscovery { force: true });
        } else if withdrew {
            self.inner
                .emit(DirectLanEvent::PublishDiscovery { force: false });
        }
    }

    pub fn inventory(&self) -> DirectLanInventory {
        let st = self.inner.state.lock().unwrap();
        let now_ms = system_now_ms();
        let pin = st
            .next_cert
            .as_ref()
            .map(|n| n.certificate.pin.as_str())
            .or_else(|| st.current_cert.as_ref().map(|c| c.pin.as_str()));
        let Some(pin) = pin else {
            return DirectLanInventory {
                v: DIRECT_FLOW_VERSION,
                enabled: st.enabled,
                endpoints: Vec::new(),
            };
        };
        if self.inner.ready_from_state(&st, now_ms).is_none() {
            return DirectLanInventory {
                v: DIRECT_FLOW_VERSION,
                enabled: st.enabled,
                endpoints: Vec::new(),
            };
        }
        let mut rows: Vec<(&DirectAddress, String)> = st
            .listeners
            .values()
            .map(|l| (&l.address, l.origin.clone()))
            .collect();
        rows.sort_by(|(a, _), (b, _)| a.index.cmp(&b.index).then_with(|| a.address.cmp(&b.address)));
        let endpoints = rows
            .into_iter()
            .map(|(_, origin)| DirectLanEndpoint {
                origin,
                spki_sha256: pin.to_owned(),
            })
            .collect();
        DirectLanInventory {
            v: DIRECT_FLOW_VERSION,
            enabled: st.enabled,
            endpoints,
        }
    }

    pub fn send_to_peer(&self, peer_device: &str, raw: impl Into<String>) -> bool {
        let raw = raw.into();
        if raw.len() > MAX_DIRECT_BYTES {
            return false;
        }
        let Ok(frame) = serde_json::from_str::<Value>(&raw) else {
            return false;
        };
        if frame.get("t").and_then(Value::as_str) != Some("device_direct") {
            return false;
        }
        let Some(cmd) = frame.get("cmd").and_then(Value::as_object) else {
            return false;
        };
        let Some(to) = cmd.get("to").and_then(Value::as_str) else {
            return false;
        };
        let Some(id) = cmd.get("id").and_then(Value::as_str) else {
            return false;
        };
        if !is_device_id(to) || to != peer_device || id.is_empty() {
            return false;
        }

        let wake_tx = {
            let mut st = self.inner.state.lock().unwrap();
            let now_ms = system_now_ms();
            if self.inner.ready_from_state(&st, now_ms).is_none() {
                return false;
            }
            let Some(route) = st.routes.get(peer_device) else {
                return false;
            };
            if !route.negotiated.load(Ordering::Acquire) {
                return false;
            }
            let ctrl_tx = route.ctrl_tx.clone();
            let outbound = Arc::clone(&route.outbound);
            let enqueued =
                outbound
                    .lock()
                    .unwrap()
                    .enqueue(id.to_owned(), raw, now_ms, &mut st.global_queue_bytes);
            if !enqueued {
                return false;
            }
            ctrl_tx
        };

        wake_tx.send(RouteControl::WakeOutbound).is_ok()
    }

    pub fn drop_peer(&self, peer_device: &str) {
        let ctrl_tx = {
            let st = self.inner.state.lock().unwrap();
            st.routes.get(peer_device).map(|r| r.ctrl_tx.clone())
        };
        if let Some(tx) = ctrl_tx {
            let _ = tx.send(RouteControl::Close {
                code: 4409,
                reason: "replaced",
                lost: false,
            });
        }
    }

    pub fn connected_peers(&self) -> Vec<String> {
        let st = self.inner.state.lock().unwrap();
        let mut peers: Vec<String> = st.routes.keys().cloned().collect();
        peers.sort();
        peers
    }

    pub fn stop(&self) {
        let published = {
            let mut st = self.inner.state.lock().unwrap();
            self.inner.stop_locked(&mut st)
        };
        if published {
            self.inner
                .emit(DirectLanEvent::PublishDiscovery { force: false });
        }
    }

    /// Test-only helper: stages & promotes a real EC P-256 certificate and binds a full
    /// TLS 1.3 + WebSocket `/ws` listener on `127.0.0.1:0` wired directly into this manager.
    #[cfg(test)]
    async fn start_loopback_listener_for_test(&self) -> Result<(String, DirectCertificate), DirectLanError> {
        let session = {
            let mut st = self.inner.state.lock().unwrap();
            st.skip_monitor_for_test = true;
            if let Some(monitor) = st.monitor_task.take() {
                monitor.abort();
            }
            self.inner.withdraw_locked(&mut st);
            st.session = st.session.wrapping_add(1);
            st.session
        };
        let cert = self.inner.certificates.stage().await?;
        self.inner.certificates.promote()?;
        {
            let mut st = self.inner.state.lock().unwrap();
            st.current_cert = Some(cert.clone());
        }
        let address = DirectAddress {
            host: "127.0.0.1".to_owned(),
            address: "127.0.0.1".to_owned(),
            name: "loopback".to_owned(),
            index: 0,
        };
        let listener = self
            .inner
            .start_listener(address.clone(), cert.clone(), session, true)
            .await?;
        let origin = listener.origin.clone();
        {
            let mut st = self.inner.state.lock().unwrap();
            st.listeners.insert(address.host, listener);
        }
        Ok((origin, cert))
    }

    #[cfg(test)]
    async fn stage_next_cert_for_test(&self) -> Result<DirectCertificate, DirectLanError> {
        let next = self.inner.certificates.stage().await?;
        let mut st = self.inner.state.lock().unwrap();
        st.next_cert = Some(StagedCert {
            certificate: next.clone(),
            advertised_seq: None,
        });
        Ok(next)
    }

    #[cfg(test)]
    fn mark_key_request_pending_for_test(&self) {
        let mut st = self.inner.state.lock().unwrap();
        st.key_request_pending = true;
    }

    #[cfg(test)]
    fn socket_counts_for_test(&self) -> (usize, usize) {
        let st = self.inner.state.lock().unwrap();
        (st.total_sockets, st.pending_sockets)
    }
}

impl Drop for DirectLanManager {
    fn drop(&mut self) {
        self.stop();
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{
        account_from_entropy, build_command, create_device, ed25519_public_key, open_command,
    };
    use crate::identity_ext::{
        build_add_entry, build_genesis_entry, build_revoke_entry, join_request,
    };
    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
    use rustls::pki_types::ServerName;
    use rustls::{DigitallySignedStruct, Error as RustlsError, SignatureScheme};
    use tempfile::tempdir;
    use tokio_rustls::TlsConnector;

    /// Test TLS client verifier that pins exact SPKI SHA-256 (matching Bosun client behavior)
    /// and skips hostname verification for IP-literal self-signed certs.
    #[derive(Debug)]
    struct PinnedSpkiVerifier {
        expected_pin: String,
    }

    impl ServerCertVerifier for PinnedSpkiVerifier {
        fn verify_server_cert(
            &self,
            end_entity: &CertificateDer<'_>,
            _intermediates: &[CertificateDer<'_>],
            _server_name: &ServerName<'_>,
            _ocsp_response: &[u8],
            _now: rustls::pki_types::UnixTime,
        ) -> Result<ServerCertVerified, RustlsError> {
            let (spki_der, _, _) = parse_x509_p256_spki_and_expiry(end_entity.as_ref())
                .map_err(|_| RustlsError::InvalidCertificate(rustls::CertificateError::BadEncoding))?;
            let actual_pin = b64u(&sha256_parts(&[&spki_der]));
            if actual_pin != self.expected_pin {
                return Err(RustlsError::InvalidCertificate(
                    rustls::CertificateError::ApplicationVerificationFailure,
                ));
            }
            Ok(ServerCertVerified::assertion())
        }

        fn verify_tls12_signature(
            &self,
            message: &[u8],
            cert: &CertificateDer<'_>,
            dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, RustlsError> {
            rustls::crypto::verify_tls12_signature(
                message,
                cert,
                dss,
                &ring_crypto_provider().signature_verification_algorithms,
            )
        }

        fn verify_tls13_signature(
            &self,
            message: &[u8],
            cert: &CertificateDer<'_>,
            dss: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, RustlsError> {
            let (_, ec_pub_point, _) = parse_x509_p256_spki_and_expiry(cert.as_ref())
                .map_err(|_| RustlsError::InvalidCertificate(rustls::CertificateError::BadEncoding))?;
            let provider = ring_crypto_provider();
            let valid = provider
                .signature_verification_algorithms
                .mapping
                .iter()
                .find(|(scheme, _)| *scheme == dss.scheme)
                .is_some_and(|(_, algs)| {
                    algs.iter()
                        .any(|alg| alg.verify_signature(&ec_pub_point, message, dss.signature()).is_ok())
                });
            if valid {
                Ok(HandshakeSignatureValid::assertion())
            } else {
                Err(RustlsError::InvalidCertificate(
                    rustls::CertificateError::BadSignature,
                ))
            }
        }

        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            ring_crypto_provider()
                .signature_verification_algorithms
                .supported_schemes()
        }
    }

    async fn connect_pinned_ws(
        origin: &str,
        path: &str,
        expected_pin: &str,
    ) -> Result<
        tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<TcpStream>>,
        String,
    > {
        let parsed = parse_url_strict(origin).ok_or("invalid origin")?;
        let port = parsed.port.ok_or("missing port")?;
        let tcp = TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|e| format!("tcp connect: {e}"))?;

        let provider = Arc::new(ring_crypto_provider());
        let client_cfg = rustls::ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(|e| format!("tls config: {e}"))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(PinnedSpkiVerifier {
                expected_pin: expected_pin.to_owned(),
            }))
            .with_no_client_auth();
        let connector = TlsConnector::from(Arc::new(client_cfg));
        let server_name = ServerName::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST).into());
        let tls = connector
            .connect(server_name, tcp)
            .await
            .map_err(|e| format!("tls handshake: {e}"))?;

        let url = format!("{origin}{path}");
        let (ws, _resp) = tokio_tungstenite::client_async(url, tls)
            .await
            .map_err(|e| format!("ws handshake: {e}"))?;
        Ok(ws)
    }

    async fn send_tls12_client_hello_and_expect_reject(origin: &str) {
        let parsed = parse_url_strict(origin).unwrap();
        let port = parsed.port.unwrap();
        let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        // Minimal TLS 1.2-only ClientHello (no supported_versions TLS 1.3 extension).
        let mut body = Vec::new();
        body.extend_from_slice(&[0x03, 0x03]); // client_version = TLS 1.2
        body.extend_from_slice(&[0x11u8; 32]); // random
        body.push(0x00); // session_id_len = 0
        body.extend_from_slice(&[0x00, 0x02, 0xc0, 0x2b]); // cipher_suites: TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256
        body.extend_from_slice(&[0x01, 0x00]); // compression_methods: null
        body.extend_from_slice(&[0x00, 0x00]); // extensions_len = 0

        let body_len = body.len();
        let mut hs = vec![
            0x01, // ClientHello
            ((body_len >> 16) & 0xff) as u8,
            ((body_len >> 8) & 0xff) as u8,
            (body_len & 0xff) as u8,
        ];
        hs.extend_from_slice(&body);

        let hs_len = hs.len();
        let mut record = vec![
            0x16, // Handshake
            0x03,
            0x03, // TLS 1.2 record version
            ((hs_len >> 8) & 0xff) as u8,
            (hs_len & 0xff) as u8,
        ];
        record.extend_from_slice(&hs);

        tcp.write_all(&record).await.unwrap();
        let mut resp = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(2), tcp.read(&mut resp))
            .await
            .expect("TLS 1.2 rejection timeout")
            .unwrap();
        // Server must either close (0 bytes) or return a TLS Fatal Alert (content_type 0x15, level 0x02).
        if n > 0 {
            assert_eq!(resp[0], 0x15, "expected TLS alert record for TLS 1.2 ClientHello");
            assert!(n >= 7 && resp[5] == 0x02, "expected fatal TLS alert");
        }
    }

    #[test]
    fn private_address_and_tailscale_validation() {
        for bad in [
            "0.0.0.0",
            "::",
            "8.8.8.8",
            "::1",
            "127.0.0.1",
            "172.32.0.1",
            "172.15.255.255",
            "100.128.0.1",
            "100.63.255.255",
            "::ffff:192.168.0.1",
            "fe80::1%en0",
            "224.0.0.1",
            "ff02::1",
            "010.0.0.1",
            "192.168.01.1",
            "192.168.1.256",
            "192.168.1",
            "fec0::1",
            "fe00::1",
            "not-an-ip",
        ] {
            assert!(
                !is_private_direct_address(bad),
                "{bad} must be rejected as non-private"
            );
            assert!(canonical_private_address(bad).is_none());
        }

        for good in [
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.0.1",
            "100.64.0.1",
            "100.127.255.255",
            "fe80::1",
            "febf::1",
            "fc00::1",
            "fd00::1",
        ] {
            assert!(is_private_direct_address(good), "{good} must be accepted");
            assert_eq!(canonical_private_address(good).as_deref(), Some(good));
        }

        // IPv6 canonicalization (uppercase + uncompressed zeros -> lowercase compressed)
        assert_eq!(
            canonical_private_address("FE80:0000:0000:0000:0000:0000:0000:0001").as_deref(),
            Some("fe80::1")
        );
        assert_eq!(
            canonical_private_address("FD12:0000:0000:0000::00AB").as_deref(),
            Some("fd12::ab")
        );

        assert!(is_tailscale_ipv4("100.64.0.1"));
        assert!(is_tailscale_ipv4("100.127.255.255"));
        assert!(!is_tailscale_ipv4("100.63.255.255"));
        assert!(!is_tailscale_ipv4("100.128.0.1"));
        assert!(!is_tailscale_ipv4("fc00::1"));
        assert!(!is_tailscale_ipv4("0100.64.0.1"));
    }

    #[test]
    fn direct_relay_offer_matches_ts_parity() {
        let issuer_https = "https://account.example.test";
        let issuer_wss = "wss://account.example.test/ws";
        let live = "wss://relay.example.test";

        // Legacy mode (relayTransport = false)
        assert_eq!(
            direct_relay_offer(false, Some(1), Some(live), issuer_https, Some(live), false),
            None
        );
        // Version mismatch
        assert_eq!(
            direct_relay_offer(true, Some(2), Some(live), issuer_https, Some(live), false),
            None
        );
        // Valid split offer with wss:// account URL -> converted to https://
        assert_eq!(
            direct_relay_offer(
                true,
                Some(1),
                Some(live),
                issuer_wss,
                Some("wss://relay.example.test/ws"),
                false
            ),
            Some(DirectAuthority {
                issuer: issuer_https.to_owned(),
                audience: live.to_owned(),
            })
        );
        // Origin mismatch
        assert_eq!(
            direct_relay_offer(
                true,
                Some(1),
                Some(live),
                issuer_https,
                Some("wss://different.example.test"),
                false
            ),
            None
        );
        // Same host as account URL rejected
        assert_eq!(
            direct_relay_offer(
                true,
                Some(1),
                Some("wss://account.example.test"),
                issuer_wss,
                Some("wss://account.example.test/ws"),
                false
            ),
            None
        );
        // Loopback ws:// allowed only when allow_loopback = true
        assert_eq!(
            direct_relay_offer(
                true,
                Some(1),
                Some("ws://127.0.0.1:9001"),
                "ws://127.0.0.1:9000/ws",
                Some("ws://127.0.0.1:9001/ws"),
                false
            ),
            None
        );
        assert_eq!(
            direct_relay_offer(
                true,
                Some(1),
                Some("ws://127.0.0.1:9001"),
                "ws://127.0.0.1:9000/ws",
                Some("ws://127.0.0.1:9001/ws"),
                true
            ),
            Some(DirectAuthority {
                issuer: "http://127.0.0.1:9000".to_owned(),
                audience: "ws://127.0.0.1:9001".to_owned(),
            })
        );
        // Query, hash, userinfo, or bad path rejected
        for bad_live in [
            "wss://relay.example.test/other",
            "wss://relay.example.test/ws?x=1",
            "wss://relay.example.test/ws#frag",
            "wss://user:pass@relay.example.test/ws",
        ] {
            assert_eq!(
                direct_relay_offer(true, Some(1), Some(live), issuer_https, Some(bad_live), false),
                None,
                "{bad_live} must be rejected"
            );
        }
    }

    #[test]
    fn relay_verification_keys_closed_and_bounded() {
        let valid_pub = b64u(&[0u8; 32]);
        let entry = json!({ "kid": "key.1", "pub": valid_pub });
        let ok = relay_verification_keys(&json!({ "v": 0, "t": "relay_keys", "keys": [entry] }))
            .expect("valid relay_keys");
        assert_eq!(ok.len(), 1);
        assert_eq!(ok.get("key.1"), Some(&[0u8; 32]));

        // Duplicate kid rejected
        assert!(relay_verification_keys(&json!({
            "v": 0, "t": "relay_keys", "keys": [entry, entry]
        }))
        .is_none());
        // Padded base64 rejected
        assert!(relay_verification_keys(&json!({
            "v": 0, "t": "relay_keys", "keys": [{ "kid": "key.1", "pub": format!("{valid_pub}=") }]
        }))
        .is_none());
        // Extra top-level field rejected
        assert!(relay_verification_keys(&json!({
            "v": 0, "t": "relay_keys", "keys": [entry], "other": true
        }))
        .is_none());
        // Space in kid rejected
        assert!(relay_verification_keys(&json!({
            "v": 0, "t": "relay_keys", "keys": [{ "kid": "bad kid", "pub": valid_pub }]
        }))
        .is_none());
        // More than 4 keys rejected
        assert!(relay_verification_keys(&json!({
            "v": 0, "t": "relay_keys", "keys": [
                { "kid": "k1", "pub": valid_pub },
                { "kid": "k2", "pub": valid_pub },
                { "kid": "k3", "pub": valid_pub },
                { "kid": "k4", "pub": valid_pub },
                { "kid": "k5", "pub": valid_pub }
            ]
        }))
        .is_none());
    }

    #[test]
    fn relay_access_jwt_strict_verification() {
        let seed = [7u8; 32];
        let kid = "test-signer";
        let mut keys = HashMap::new();
        keys.insert(kid.to_owned(), ed25519_public_key(&seed));

        // Exact RFC 8032 test 1 vector from packages/crypto/src/relay-access.test.ts
        let account = format!("acc_{}", "a".repeat(26));
        let device = "dev_eh7ddx5bksrgcytl7bkai36se4";
        let pub_b64 = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
        let iat = 1_600_000_000i64;
        let exp = 1_600_000_120i64;
        let claims = json!({
            "iss": "https://accounts.example",
            "aud": "wss://live.example",
            "account": account,
            "device": device,
            "role": "client",
            "pub": pub_b64,
            "iat": iat,
            "exp": exp,
        });

        let token = issue_relay_access_token(&claims, kid, &seed).expect("issue valid jwt");
        let verified = verify_relay_access_token(
            &token,
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat,
        )
        .expect("verify valid jwt");
        assert_eq!(verified.device, device);
        assert_eq!(verified.kid, kid);
        assert_eq!(verified.public_key, from_b64u_fixed::<32>(pub_b64).unwrap());

        // Wrong issuer / audience / key
        assert!(verify_relay_access_token(
            &token,
            "https://other.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());
        assert!(verify_relay_access_token(
            &token,
            "https://accounts.example",
            "wss://other.example",
            &keys,
            iat
        )
        .is_none());
        assert!(verify_relay_access_token(
            &token,
            "https://accounts.example",
            "wss://live.example",
            &HashMap::new(),
            iat
        )
        .is_none());

        // Clock bounds: iat <= now + 5, exp > now
        assert!(verify_relay_access_token(
            &token,
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat - 5
        )
        .is_some());
        assert!(verify_relay_access_token(
            &token,
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat - 6
        )
        .is_none());
        assert!(verify_relay_access_token(
            &token,
            "https://accounts.example",
            "wss://live.example",
            &keys,
            exp
        )
        .is_none());

        // Tampered signature
        let parts: Vec<&str> = token.split('.').collect();
        let last = parts[2].chars().last().unwrap();
        let tampered_sig = format!(
            "{}{}",
            &parts[2][..parts[2].len() - 1],
            if last == 'A' { 'Q' } else { 'A' }
        );
        let tampered = format!("{}.{}.{}", parts[0], parts[1], tampered_sig);
        assert!(verify_relay_access_token(
            &tampered,
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());

        // Helper for raw signed tokens
        let raw_token = |header_bytes: &[u8], payload_bytes: &[u8]| -> String {
            let input = format!("{}.{}", b64u(header_bytes), b64u(payload_bytes));
            let sig = ed25519_sign(&seed, input.as_bytes());
            format!("{input}.{}", b64u(&sig))
        };

        let header_json = serde_json::to_string(&json!({
            "alg": "Ed25519",
            "typ": "bosun-relay-access+jwt",
            "kid": kid,
        }))
        .unwrap();
        let payload_json = serde_json::to_string(&claims).unwrap();

        // Pretty-printed JSON payload is accepted (original bytes signed)
        let pretty_payload = serde_json::to_string_pretty(&claims).unwrap();
        assert!(verify_relay_access_token(
            &raw_token(header_json.as_bytes(), pretty_payload.as_bytes()),
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_some());

        // Duplicate key via unicode escape rejected
        let dup_header = header_json.replace("\"kid\"", "\"kid\":\"other\",\"k\\u0069d\"");
        assert!(verify_relay_access_token(
            &raw_token(dup_header.as_bytes(), payload_json.as_bytes()),
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());

        // Duplicate key with nested object in payload rejected
        let dup_payload = format!("{{\"role\":{{\"hidden\":true}},{}", &payload_json[1..]);
        assert!(verify_relay_access_token(
            &raw_token(header_json.as_bytes(), dup_payload.as_bytes()),
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());

        // UTF-8 BOM rejected
        let mut bom_header = vec![0xef, 0xbb, 0xbf];
        bom_header.extend_from_slice(header_json.as_bytes());
        assert!(verify_relay_access_token(
            &raw_token(&bom_header, payload_json.as_bytes()),
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());

        // TTL > 120 rejected
        let mut long_ttl = claims.clone();
        long_ttl["exp"] = json!(iat + 121);
        assert!(verify_relay_access_token(
            &raw_token(
                header_json.as_bytes(),
                serde_json::to_string(&long_ttl).unwrap().as_bytes()
            ),
            "https://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());

        // Non-loopback http:// issuer rejected
        let mut insecure_iss = claims.clone();
        insecure_iss["iss"] = json!("http://accounts.example");
        assert!(verify_relay_access_token(
            &raw_token(
                header_json.as_bytes(),
                serde_json::to_string(&insecure_iss).unwrap().as_bytes()
            ),
            "http://accounts.example",
            "wss://live.example",
            &keys,
            iat
        )
        .is_none());
    }

    #[tokio::test]
    async fn certificate_spki_matches_openssl_and_rejects_mismatch() {
        let dir = tempdir().unwrap();
        let certs = DirectCertificates::new(dir.path());
        let cert1 = certs.stage().await.expect("stage cert1");
        certs.promote().expect("promote cert1");
        let loaded = certs.read(false).expect("read cert1").expect("some cert1");
        assert_eq!(loaded.pin, cert1.pin);
        assert_eq!(loaded.pin.len(), 43);
        assert!(loaded.expires_at > system_now_ms() + 300 * 24 * 60 * 60 * 1_000);

        // Cross-check SPKI SHA-256 independently against `openssl x509 -pubkey -noout`.
        let cert_path = dir.path().join("check-cert.pem");
        fs::write(&cert_path, &loaded.cert).unwrap();
        let openssl = find_static_binary(OPENSSL_BINARIES).expect("openssl binary");
        let out = tokio::process::Command::new(openssl)
            .args(["x509", "-in"])
            .arg(&cert_path)
            .args(["-pubkey", "-noout"])
            .output()
            .await
            .expect("openssl x509 -pubkey");
        assert!(out.status.success());
        let pub_pem = String::from_utf8(out.stdout).unwrap();
        let (_, openssl_spki_der) = extract_pem_block(
            &pub_pem,
            "-----BEGIN PUBLIC KEY-----",
            "-----END PUBLIC KEY-----",
        )
        .expect("PUBLIC KEY block from openssl");
        let openssl_pin = b64u(&sha256_parts(&[&openssl_spki_der]));
        assert_eq!(
            loaded.pin, openssl_pin,
            "pure-Rust ASN.1 DER SPKI SHA-256 must match OpenSSL exactly"
        );

        // Verify mismatched private key + certificate is rejected.
        let cert2 = certs.stage().await.expect("stage cert2");
        assert_ne!(cert2.pin, cert1.pin);
        let mismatched_bundle = format!("{}{}", cert2.key, cert1.cert);
        assert!(
            parse_certificate_bundle(&mismatched_bundle).is_err(),
            "mismatched key/cert bundle must be rejected"
        );
    }

    #[tokio::test]
    async fn discover_direct_addresses_returns_sorted_valid_private_addresses() {
        let addrs = discover_direct_addresses().await;
        assert!(addrs.len() <= 4);
        for a in &addrs {
            assert!(is_private_direct_address(&a.address));
            assert!(a.index > 0);
        }
        for pair in addrs.windows(2) {
            assert!(
                (pair[0].index, &pair[0].address) <= (pair[1].index, &pair[1].address),
                "addresses must be sorted by (index, address)"
            );
        }
    }

    #[tokio::test]
    async fn full_tls13_wss_handshake_direct_flow_refresh_rotation_and_revocation() {
        let dir = tempdir().unwrap();

        // Build real Bosun account + enrolled client & machine DeviceList
        let entropy = [42u8; 16];
        let account_keys = account_from_entropy(&entropy, None).unwrap();
        let account = account_keys.account.clone();
        let client = create_device(DeviceRole::Client);
        let machine = create_device(DeviceRole::Machine);

        let mut list = DeviceList::new(&account).unwrap();
        let e1 = build_genesis_entry(&account_keys, &join_request(&client, &account), 1).unwrap();
        list.append(&e1).unwrap();
        let e2 = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &join_request(&machine, &account),
            2,
        )
        .unwrap();
        list.append(&e2).unwrap();

        let issuer = "https://account.example.test";
        let audience = "wss://relay.example.test";
        let relay_seed = [12u8; 32];
        let relay_pub = ed25519_public_key(&relay_seed);
        let kid = "key.1";

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let mgr = DirectLanManager::new(dir.path(), machine.clone(), true, event_tx);
        mgr.update_device_list(&list);
        mgr.set_authority(
            Some(DirectAuthority {
                issuer: issuer.to_owned(),
                audience: audience.to_owned(),
            }),
            Some(account.clone()),
        );

        // Expect initial RequestRelayKeys event
        let first_evt = event_rx.recv().await.expect("initial event");
        assert!(matches!(first_evt, DirectLanEvent::RequestRelayKeys));

        // Feed valid relay_keys
        mgr.receive_keys(&json!({
            "v": 0,
            "t": "relay_keys",
            "keys": [{ "kid": kid, "pub": b64u(&relay_pub) }],
        }));

        // Start loopback TLS 1.3 + WSS listener wired into DirectLanManager
        let (origin, cert) = mgr
            .start_loopback_listener_for_test()
            .await
            .expect("start loopback listener");

        let inv = mgr.inventory();
        assert_eq!(inv.v, 1);
        assert!(inv.enabled);
        assert_eq!(inv.endpoints.len(), 1);
        assert_eq!(inv.endpoints[0].origin, origin);
        assert_eq!(inv.endpoints[0].spki_sha256, cert.pin);

        // 1. Verify TLS 1.2 downgrade is rejected
        send_tls12_client_hello_and_expect_reject(&origin).await;

        // 2. Verify non-/ws path gets rejected (404)
        let bad_path_res = connect_pinned_ws(&origin, "/other", &cert.pin).await;
        assert!(bad_path_res.is_err(), "non-/ws path must be rejected");

        let mint_token = |iat_offset: i64, ttl: i64| -> String {
            let iat = Utc::now().timestamp() + iat_offset;
            issue_relay_access_token(
                &json!({
                    "iss": issuer,
                    "aud": audience,
                    "account": account,
                    "device": client.device,
                    "role": "client",
                    "pub": b64u(&client.sign_public),
                    "iat": iat,
                    "exp": iat + ttl,
                }),
                kid,
                &relay_seed,
            )
            .unwrap()
        };

        // 3. Verify wrong signature domain gets closed with 4401
        {
            let mut ws = connect_pinned_ws(&origin, "/ws", &cert.pin)
                .await
                .expect("connect tls13 ws");
            ws.send(Message::Text(
                serde_json::to_string(&json!({
                    "v": 0,
                    "t": "hello",
                    "mode": "device",
                    "account": account,
                    "device": client.device,
                    "machine": machine.device,
                }))
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
            let challenge: Value = match ws.next().await.unwrap().unwrap() {
                Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
                other => panic!("expected challenge text, got {other:?}"),
            };
            assert_eq!(challenge["t"], "challenge");
            assert_eq!(challenge["origin"], origin);

            // Sign wrong digest (all zeros)
            let bad_sig = b64u(&ed25519_sign(&client.sign_seed, &[0u8; 32]));
            ws.send(Message::Text(
                serde_json::to_string(&json!({
                    "v": 0,
                    "t": "auth",
                    "token": mint_token(0, 90),
                    "sig": bad_sig,
                }))
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
            let close_frame = loop {
                match ws.next().await {
                    Some(Ok(Message::Close(cf))) => break cf,
                    Some(Ok(_)) => continue,
                    other => panic!("expected close 4401, got {other:?}"),
                }
            };
            assert_eq!(u16::from(close_frame.unwrap().code), 4401);
        }

        // 4. Full valid handshake -> direct_flow -> bidirectional device_direct -> relay_refresh
        let mut ws = connect_pinned_ws(&origin, "/ws", &cert.pin)
            .await
            .expect("connect valid tls13 ws");
        ws.send(Message::Text(
            serde_json::to_string(&json!({
                "v": 0,
                "t": "hello",
                "mode": "device",
                "account": account,
                "device": client.device,
                "machine": machine.device,
            }))
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let challenge: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("expected challenge, got {other:?}"),
        };
        let digest = machine_direct_auth_digest(
            &account,
            &client.device,
            &machine.device,
            challenge["origin"].as_str().unwrap(),
            challenge["nonce"].as_str().unwrap(),
            challenge["at"].as_i64().unwrap(),
        )
        .unwrap();
        let sig = b64u(&ed25519_sign(&client.sign_seed, &digest));
        let token1 = mint_token(0, 60);
        ws.send(Message::Text(
            serde_json::to_string(&json!({
                "v": 0,
                "t": "auth",
                "token": token1,
                "sig": sig,
            }))
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();

        let welcome: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("expected welcome, got {other:?}"),
        };
        assert_eq!(welcome, json!({ "v": 0, "t": "welcome" }));
        assert_eq!(mgr.connected_peers(), vec![client.device.clone()]);

        // Negotiate direct_flow v1
        ws.send(Message::Text(
            serde_json::to_string(&json!({ "v": 0, "t": "direct_flow", "version": 1 }))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();
        let ready: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("expected direct_flow_ready, got {other:?}"),
        };
        assert_eq!(ready, json!({ "v": 0, "t": "direct_flow_ready", "version": 1 }));

        // Inbound device_direct (client -> machine)
        let in_id = format!("tun_{}", b64u(&random_bytes::<16>()));
        let in_cmd = build_command(
            &client,
            &machine.device,
            &machine.box_public,
            &in_id,
            &json!({ "op": "ports_list" }),
            None,
            None,
        )
        .unwrap();
        let in_frame = json!({ "v": 0, "t": "device_direct", "cmd": in_cmd });
        ws.send(Message::Text(serde_json::to_string(&in_frame).unwrap().into()))
            .await
            .unwrap();

        let fwd: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("expected forwarded, got {other:?}"),
        };
        assert_eq!(fwd, json!({ "v": 0, "t": "forwarded", "id": in_id }));

        let inbound_evt = tokio::time::timeout(Duration::from_secs(2), event_rx.recv())
            .await
            .expect("inbound event timeout")
            .expect("inbound event");
        match inbound_evt {
            DirectLanEvent::InboundDirect {
                peer_device, value, ..
            } => {
                assert_eq!(peer_device, client.device);
                let parsed_cmd = parse_command_envelope(&value["cmd"]).unwrap();
                let opened: Value = open_command(&parsed_cmd, &client.sign_public, &machine).unwrap();
                assert_eq!(opened["op"], "ports_list");
            }
            other => panic!("expected InboundDirect, got {other:?}"),
        }

        // Outbound device_direct (machine -> client) with busy retry + forwarded ack
        let out_id = format!("pty_{}", b64u(&random_bytes::<16>()));
        let out_cmd = build_command(
            &machine,
            &client.device,
            &client.box_public,
            &out_id,
            &json!({ "op": "pty_out", "data": "hello" }),
            None,
            None,
        )
        .unwrap();
        let out_raw = serde_json::to_string(&json!({ "v": 0, "t": "device_direct", "cmd": out_cmd }))
            .unwrap();
        assert!(mgr.send_to_peer(&client.device, out_raw));

        let received_out: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("expected outbound device_direct, got {other:?}"),
        };
        assert_eq!(received_out["t"], "device_direct");
        let out_parsed = parse_command_envelope(&received_out["cmd"]).unwrap();
        assert_eq!(out_parsed.id, out_id);
        let opened_out: Value = open_command(&out_parsed, &machine.sign_public, &client).unwrap();
        assert_eq!(opened_out["data"], "hello");

        // Reply busy (100ms), verify redelivery, then reply forwarded
        ws.send(Message::Text(
            serde_json::to_string(&json!({
                "v": 0,
                "t": "error",
                "code": "busy",
                "id": out_id,
                "retryAfterMs": 100,
            }))
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        let redelivered: Value =
            match tokio::time::timeout(Duration::from_secs(2), ws.next())
                .await
                .expect("retry timeout")
                .unwrap()
                .unwrap()
            {
                Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
                other => panic!("expected retried device_direct, got {other:?}"),
            };
        assert_eq!(redelivered["cmd"]["id"], out_id);
        ws.send(Message::Text(
            serde_json::to_string(&json!({ "v": 0, "t": "forwarded", "id": out_id }))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();

        // 5. relay_refresh with later expiry succeeds
        let token2 = mint_token(0, 110);
        ws.send(Message::Text(
            serde_json::to_string(&json!({ "v": 0, "t": "relay_refresh", "token": token2 }))
                .unwrap()
                .into(),
        ))
        .await
        .unwrap();
        let refreshed: Value = match ws.next().await.unwrap().unwrap() {
            Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            other => panic!("expected relay_refreshed, got {other:?}"),
        };
        assert_eq!(refreshed["t"], "relay_refreshed");
        assert!(refreshed["exp"].as_i64().unwrap() > Utc::now().timestamp() + 90);

        // 6. Seamless live certificate rotation via on_disc_advertised -> on_disc_stored
        let next_cert = mgr.stage_next_cert_for_test().await.expect("stage next cert");
        assert_ne!(next_cert.pin, cert.pin);
        let staged_inv = mgr.inventory();
        assert_eq!(staged_inv.endpoints[0].spki_sha256, next_cert.pin);
        mgr.on_disc_advertised(7, &staged_inv);
        mgr.on_disc_stored(7);
        // Existing listener now serves rotated cert without rebinding TCP port!
        let probe_ws = connect_pinned_ws(&origin, "/ws", &next_cert.pin)
            .await
            .expect("connect using rotated certificate pin");
        drop(probe_ws);

        // 7. DeviceList client revocation closes active route with 4401 + emits RouteClosed
        let client2 = create_device(DeviceRole::Client);
        let e3 = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &join_request(&client2, &account),
            3,
        )
        .unwrap();
        list.append(&e3).unwrap();
        let e4 = build_revoke_entry(
            &list,
            &client2.device,
            &client2.sign_seed,
            &client.device,
            4,
            vec![],
        )
        .unwrap();
        list.append(&e4).unwrap();

        mgr.update_device_list(&list);

        let revoked_close = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match ws.next().await {
                    Some(Ok(Message::Close(cf))) => break cf,
                    Some(Ok(_)) => continue,
                    other => panic!("expected close 4401 on revocation, got {other:?}"),
                }
            }
        })
        .await
        .expect("revocation close timeout");
        assert_eq!(u16::from(revoked_close.unwrap().code), 4401);

        // Drain events until RouteClosed for revoked client
        let closed_evt = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match event_rx.recv().await {
                    Some(DirectLanEvent::RouteClosed { peer_device, lost }) => {
                        break (peer_device, lost)
                    }
                    Some(_) => continue,
                    None => panic!("event channel closed"),
                }
            }
        })
        .await
        .expect("RouteClosed event timeout");
        assert_eq!(closed_evt, (client.device.clone(), true));

        // 8. Signing key removal check via receive_keys + clean stop
        mgr.mark_key_request_pending_for_test();
        mgr.receive_keys(&json!({ "v": 0, "t": "relay_keys", "keys": [] }));
        assert!(mgr.inventory().endpoints.is_empty());

        mgr.stop();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(mgr.connected_peers().len(), 0);
        let (total, pending) = mgr.socket_counts_for_test();
        assert_eq!(pending, 0);
        assert!(total <= 1);
    }

    #[test]
    fn direct_lan_inventory_validation_and_x509_time_parsing() {
        let pin = b64u(&[0u8; 32]);
        let good = json!({
            "v": 1,
            "enabled": true,
            "endpoints": [
                { "origin": "wss://192.168.1.2:1234", "spkiSha256": pin },
                { "origin": "wss://[fd12::1]:1234", "spkiSha256": pin },
            ]
        });
        let parsed = read_direct_lan_inventory(&good).expect("valid inventory");
        assert_eq!(parsed.endpoints.len(), 2);

        for bad_origin in [
            "ws://192.168.1.2:1234",
            "wss://example.invalid:1234",
            "wss://0.0.0.0:1234",
            "wss://8.8.8.8:1234",
            "wss://[::ffff:192.168.1.2]:1234",
            "wss://[fe80::1%25en0]:1234",
            "wss://192.168.1.2:1234/ws",
            "wss://192.168.1.2:1234?",
            "wss://192.168.1.2:443",
        ] {
            let bad = json!({
                "v": 1,
                "enabled": true,
                "endpoints": [{ "origin": bad_origin, "spkiSha256": pin }]
            });
            assert!(
                read_direct_lan_inventory(&bad).is_none(),
                "{bad_origin} must be rejected in DirectLanInventory"
            );
        }

        // Disabled inventory with non-empty endpoints rejected
        assert!(read_direct_lan_inventory(&json!({
            "v": 1,
            "enabled": false,
            "endpoints": [{ "origin": "wss://192.168.1.2:1234", "spkiSha256": pin }]
        }))
        .is_none());

        // UTCTime and GeneralizedTime parsing
        let utc_ms = parse_x509_time_ms(0x17, b"271214051703Z").expect("valid UTCTime");
        let gen_ms = parse_x509_time_ms(0x18, b"20510102030405Z").expect("valid GeneralizedTime");
        assert!(gen_ms > utc_ms);
        assert!(parse_x509_time_ms(0x17, b"271214051703+0000").is_err());
        assert!(parse_x509_time_ms(0x18, b"20511302030405Z").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn certificates_enforce_owner_only_permissions_and_nofollow() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = tempdir().unwrap();
        let certs = DirectCertificates::new(dir.path());
        let cert = certs.stage().await.expect("stage cert");
        certs.promote().expect("promote cert");
        assert_eq!(certs.read(false).unwrap().unwrap().pin, cert.pin);

        // Relaxing file permissions to 0644 must fail
        let tls_file = dir.path().join("direct-tls").join("tls.pem");
        fs::set_permissions(&tls_file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(certs.read(false).is_err());
        fs::set_permissions(&tls_file, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(certs.read(false).is_ok());

        // Symlink must be rejected by O_NOFOLLOW
        let target = dir.path().join("external.pem");
        fs::rename(&tls_file, &target).unwrap();
        symlink(&target, &tls_file).unwrap();
        assert!(certs.read(false).is_err());
        fs::remove_file(&tls_file).unwrap();
        fs::rename(&target, &tls_file).unwrap();

        // Group-accessible directory (0755) must fail
        let tls_dir = dir.path().join("direct-tls");
        fs::set_permissions(&tls_dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(certs.read(false).is_err());
        fs::set_permissions(&tls_dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(certs.read(false).is_ok());
    }

    #[tokio::test]
    async fn route_replacement_4409_drop_peer_and_token_expiry_4401() {
        let dir = tempdir().unwrap();
        let account_keys = account_from_entropy(&[99u8; 16], None).unwrap();
        let account = account_keys.account.clone();
        let client = create_device(DeviceRole::Client);
        let machine = create_device(DeviceRole::Machine);

        let mut list = DeviceList::new(&account).unwrap();
        let e1 = build_genesis_entry(&account_keys, &join_request(&client, &account), 1).unwrap();
        list.append(&e1).unwrap();
        let e2 = build_add_entry(
            &list,
            &client.device,
            &client.sign_seed,
            &join_request(&machine, &account),
            2,
        )
        .unwrap();
        list.append(&e2).unwrap();

        let issuer = "https://account.example.test";
        let audience = "wss://relay.example.test";
        let relay_seed = [21u8; 32];
        let relay_pub = ed25519_public_key(&relay_seed);
        let kid = "k.exp";

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let mgr = DirectLanManager::new(dir.path(), machine.clone(), true, event_tx);
        mgr.update_device_list(&list);
        mgr.set_authority(
            Some(DirectAuthority {
                issuer: issuer.to_owned(),
                audience: audience.to_owned(),
            }),
            Some(account.clone()),
        );
        let _ = event_rx.recv().await;
        mgr.receive_keys(&json!({
            "v": 0,
            "t": "relay_keys",
            "keys": [{ "kid": kid, "pub": b64u(&relay_pub) }],
        }));

        let (origin, cert) = mgr.start_loopback_listener_for_test().await.unwrap();

        let auth_client = |ttl_secs: i64| {
            let origin = origin.clone();
            let pin = cert.pin.clone();
            let account = account.clone();
            let client = client.clone();
            let machine = machine.clone();
            async move {
                let mut ws = connect_pinned_ws(&origin, "/ws", &pin).await.unwrap();
                ws.send(Message::Text(
                    serde_json::to_string(&json!({
                        "v": 0,
                        "t": "hello",
                        "mode": "device",
                        "account": account,
                        "device": client.device,
                        "machine": machine.device,
                    }))
                    .unwrap()
                    .into(),
                ))
                .await
                .unwrap();
                let challenge: Value = match ws.next().await.unwrap().unwrap() {
                    Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
                    other => panic!("expected challenge, got {other:?}"),
                };
                let digest = machine_direct_auth_digest(
                    &account,
                    &client.device,
                    &machine.device,
                    challenge["origin"].as_str().unwrap(),
                    challenge["nonce"].as_str().unwrap(),
                    challenge["at"].as_i64().unwrap(),
                )
                .unwrap();
                let iat = Utc::now().timestamp();
                let token = issue_relay_access_token(
                    &json!({
                        "iss": issuer,
                        "aud": audience,
                        "account": account,
                        "device": client.device,
                        "role": "client",
                        "pub": b64u(&client.sign_public),
                        "iat": iat,
                        "exp": iat + ttl_secs,
                    }),
                    kid,
                    &relay_seed,
                )
                .unwrap();
                ws.send(Message::Text(
                    serde_json::to_string(&json!({
                        "v": 0,
                        "t": "auth",
                        "token": token,
                        "sig": b64u(&ed25519_sign(&client.sign_seed, &digest)),
                    }))
                    .unwrap()
                    .into(),
                ))
                .await
                .unwrap();
                let welcome: Value = match ws.next().await.unwrap().unwrap() {
                    Message::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
                    other => panic!("expected welcome, got {other:?}"),
                };
                assert_eq!(welcome["t"], "welcome");
                ws
            }
        };

        // Connection 1 replaced by connection 2 -> connection 1 receives close 4409
        let mut ws1 = auth_client(60).await;
        let mut ws2 = auth_client(60).await;
        let cf1 = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(Ok(Message::Close(cf))) = ws1.next().await {
                    break cf;
                }
            }
        })
        .await
        .expect("replacement close timeout");
        assert_eq!(u16::from(cf1.unwrap().code), 4409);

        // drop_peer closes ws2 with 4409 and emits RouteClosed { lost: false }
        mgr.drop_peer(&client.device);
        let cf2 = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(Ok(Message::Close(cf))) = ws2.next().await {
                    break cf;
                }
            }
        })
        .await
        .expect("drop_peer close timeout");
        assert_eq!(u16::from(cf2.unwrap().code), 4409);

        // Drain RouteClosed events: replacement (lost=true) followed by drop_peer (lost=false)
        let mut seen_drop_false = false;
        for _ in 0..4 {
            if let Ok(Some(DirectLanEvent::RouteClosed { peer_device, lost })) =
                tokio::time::timeout(Duration::from_millis(500), event_rx.recv()).await
            {
                assert_eq!(peer_device, client.device);
                if !lost {
                    seen_drop_false = true;
                    break;
                }
            }
        }
        assert!(seen_drop_false, "expected RouteClosed {{ lost: false }} from drop_peer");

        // Short-lived token (1s TTL) automatically closes with 4401 ("expired")
        let mut ws3 = auth_client(1).await;
        let cf3 = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Some(Ok(Message::Close(cf))) = ws3.next().await {
                    break cf;
                }
            }
        })
        .await
        .expect("token expiry close timeout");
        assert_eq!(u16::from(cf3.unwrap().code), 4401);

        mgr.stop();
    }

    #[test]
    fn normalizes_libressl_31_byte_p256_private_scalar_deterministically() {
        // Real test-only self-signed EC P-256 key+cert emitted by macOS LibreSSL 3.3.6 whose
        // private scalar has a leading 0x00 byte stripped (31-byte OCTET STRING in PKCS#8).
        const LIBRESSL_31B_BUNDLE: &str = "\
-----BEGIN PRIVATE KEY-----
MIGGAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBGwwagIBAQQfj05+hGJArc0BYTUg
KQc9x3zhQjuKleJIpbVfYZTbz6FEA0IABDaWkUF+MXIBozaGvaGAaavUS82u7kcW
ySG9oQw9Okw+/NGYqHg+zSiwF6jNpqlBJSdkWV/2EmWhVDXuuw7TKOw=
-----END PRIVATE KEY-----
-----BEGIN CERTIFICATE-----
MIIBGTCBwAIJALLuiFtQfncPMAoGCCqGSM49BAMCMBUxEzARBgNVBAMMCkJvc3Vu
IFRlc3QwHhcNMjYxMjIzMDkwNTMyWhcNMzYxMjIwMDkwNTMyWjAVMRMwEQYDVQQD
DApCb3N1biBUZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAENpaRQX4xcgGj
Noa9oYBpq9RLza7uRxbJIb2hDD06TD780ZioeD7NKLAXqM2mqUElJ2RZX/YSZaFU
Ne67DtMo7DAKBggqhkjOPQQDAgNIADBFAiEAoYvmfbLsc2rkrpKRe1s8ZUNVC8dV
QHIHw/yECTay+2cCICvpCqUuL6T2kfaR1J7qRqE1OjoGLfmVQeXXLwH9RVhA
-----END CERTIFICATE-----
";
        let (_, key_der) = extract_pem_block(
            LIBRESSL_31B_BUNDLE,
            "-----BEGIN PRIVATE KEY-----",
            "-----END PRIVATE KEY-----",
        )
        .unwrap();
        let raw_short_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der));
        // Confirm raw ring rejects LibreSSL 3.3.6's unpadded 31-byte scalar.
        assert!(
            rustls::crypto::ring::sign::any_ecdsa_type(&raw_short_der).is_err(),
            "raw ring must reject unpadded 31-byte P-256 scalar"
        );
        // Full `parse_certificate_bundle` normalizes it and passes cryptographic sign+verify probe!
        let parsed = parse_certificate_bundle(LIBRESSL_31B_BUNDLE)
            .expect("parse_certificate_bundle must accept normalized LibreSSL 31-byte P-256 key");
        assert!(!parsed.pin.is_empty());
    }
}
