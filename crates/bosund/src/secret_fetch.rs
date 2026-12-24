//! HTTPS requests that carry a credential the agent must not see.
//!
//! Each request goes to the one host the user approved, over a connection to a checked public
//! address, without redirects or a proxy. A response that echoes the credential is withheld.

use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use crate::secrets::SecretBytes;

pub(crate) const METHODS: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const MAX_BODY: usize = 1024 * 1024;
const MAX_HEAD: usize = 64 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

/// Where the credential goes: one header of requests to one host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Consumer {
    host: String,
    header: String,
    scheme: String,
}

impl Consumer {
    pub(crate) fn parse(value: &Value) -> Option<Self> {
        let map = value.as_object().filter(|map| {
            map.len() == 4 && map.keys().all(|k| matches!(k.as_str(), "kind" | "host" | "header" | "scheme"))
        })?;
        let text = |key: &str| map.get(key).and_then(Value::as_str);
        if text("kind")? != "http" {
            return None;
        }
        let host = text("host")?.to_ascii_lowercase();
        let labels: Vec<&str> = host.split('.').collect();
        let is_label = |label: &&str| {
            (1..=63).contains(&label.len())
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        };
        let last = labels.last()?;
        // URL parsers read a name whose last part is a number as an IPv4 address.
        let numeric = last.bytes().all(|b| b.is_ascii_digit()) || last.starts_with("0x");
        let private = matches!(*last, "localhost" | "local" | "internal") || host == "localhost.localdomain";
        if host.len() > 253 || labels.len() < 2 || !labels.iter().all(|l| is_label(&l)) || numeric || private {
            return None;
        }
        let header = text("header")?;
        let token = |b: u8| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b);
        if !(1..=128).contains(&header.len()) || !header.bytes().all(token) || is_unsafe_header(header) {
            return None;
        }
        let scheme = text("scheme")?;
        if scheme.len() > 64 || !scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b)) {
            return None;
        }
        Some(Self { host, header: header.to_owned(), scheme: scheme.to_owned() })
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({ "kind": "http", "host": self.host, "header": self.header, "scheme": self.scheme })
    }
}

/// Headers that would change where or how the request is delivered.
fn is_unsafe_header(header: &str) -> bool {
    let header = header.to_ascii_lowercase();
    header.starts_with("proxy-")
        || header.starts_with("x-forwarded-")
        || matches!(
            header.as_str(),
            "host" | "connection" | "content-length" | "transfer-encoding" | "expect" | "upgrade" | "te"
                | "trailer" | "forwarded" | "keep-alive" | "content-encoding" | "accept-encoding"
        )
}

pub(crate) fn is_header_value(value: &[u8]) -> bool {
    value.iter().all(|b| (b' '..=b'~').contains(b))
        && value.first().is_some_and(|b| *b != b' ')
        && value.last().is_some_and(|b| *b != b' ')
}

pub(crate) struct FetchRequest {
    method: String,
    target: String,
    body: Option<String>,
}

impl FetchRequest {
    pub(crate) fn parse(input: &Map<String, Value>) -> Option<Self> {
        let method = input.get("method")?.as_str().filter(|m| METHODS.contains(m))?;
        let path = input.get("path")?.as_str()?;
        if !path.starts_with('/') || path.starts_with("//") || path.contains(|c: char| c <= ' ' || "\\?#\u{7f}".contains(c)) {
            return None;
        }
        let mut target = encode(path, |b| b.is_ascii_graphic() && !b"\"<>^`{|}".contains(&b));
        match input.get("query") {
            None | Some(Value::Null) => {}
            Some(query) => {
                for (n, (key, value)) in query.as_object()?.iter().enumerate() {
                    let part = |text: &str| encode(text, |b| b.is_ascii_alphanumeric() || b"-._~".contains(&b));
                    target.push(if n == 0 { '?' } else { '&' });
                    target.push_str(&format!("{}={}", part(key), part(value.as_str()?)));
                }
            }
        }
        let body = match input.get("body") {
            None | Some(Value::Null) => None,
            Some(body) => Some(body.as_str().filter(|b| b.len() <= MAX_BODY && !matches!(method, "GET" | "HEAD"))?),
        };
        Some(Self { method: method.to_owned(), target, body: body.map(str::to_owned) })
    }
}

fn encode(text: &str, keep: impl Fn(u8) -> bool) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if keep(byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Returns the status and the body, or `None` for any failure: an error could quote the request.
pub(crate) async fn fetch(consumer: &Consumer, value: &SecretBytes, request: &FetchRequest) -> Option<(u16, String)> {
    tokio::time::timeout(TIMEOUT, async {
        let stream = connect(&consumer.host).await?;
        exchange(stream, consumer, value, request).await
    })
    .await
    .ok()
    .flatten()
}

#[derive(Debug)]
pub(crate) enum GetError {
    Connect,
    Timeout,
    Invalid,
}

/// A plain GET of public data, with the same checked connection and no credential.
pub(crate) async fn public_get(host: &str, target: &str) -> Result<(u16, Vec<u8>), GetError> {
    let exchange = async {
        let mut stream = connect(host).await.ok_or(GetError::Connect)?;
        let head = format!(
            "GET {target} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: bosund\r\nAccept: application/json\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(head.as_bytes()).await.map_err(|_| GetError::Connect)?;
        stream.flush().await.map_err(|_| GetError::Connect)?;
        read_response(&mut BufReader::new(stream), false).await.ok_or(GetError::Invalid)
    };
    tokio::time::timeout(Duration::from_secs(15), exchange).await.unwrap_or(Err(GetError::Timeout))
}

async fn connect(host: &str) -> Option<impl AsyncRead + AsyncWrite + Unpin> {
    // Resolve once and connect to a checked address, so a second lookup cannot point elsewhere.
    let addresses: Vec<_> = tokio::net::lookup_host((host, 443)).await.ok()?.collect();
    if !addresses.iter().all(|address| is_public(address.ip())) {
        return None;
    }
    let stream = TcpStream::connect(addresses.first()?).await.ok()?;
    connect_tls(host, stream).await
}

pub(crate) async fn connect_tls(host: &str, stream: TcpStream) -> Option<TlsStream<TcpStream>> {
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(crate::direct_lan::ring_crypto_provider()))
        .with_safe_default_protocol_versions()
        .ok()?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = rustls_pki_types::ServerName::try_from(host.to_owned()).ok()?;
    tokio_rustls::TlsConnector::from(Arc::new(config)).connect(name, stream).await.ok()
}

fn is_public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            const BLOCKED: [([u8; 4], u32); 14] = [
                ([0, 0, 0, 0], 8), ([10, 0, 0, 0], 8), ([100, 64, 0, 0], 10), ([127, 0, 0, 0], 8),
                ([169, 254, 0, 0], 16), ([172, 16, 0, 0], 12), ([192, 0, 0, 0], 24), ([192, 0, 2, 0], 24),
                ([192, 88, 99, 0], 24), ([192, 168, 0, 0], 16), ([198, 18, 0, 0], 15), ([198, 51, 100, 0], 24),
                ([203, 0, 113, 0], 24), ([224, 0, 0, 0], 3),
            ];
            !BLOCKED.iter().any(|(net, bits)| u32::from(ip) >> (32 - bits) == u32::from(Ipv4Addr::from(*net)) >> (32 - bits))
        }
        IpAddr::V6(ip) => {
            let within = |net: Ipv6Addr, bits: u32| u128::from(ip) >> (128 - bits) == u128::from(net) >> (128 - bits);
            // Transition ranges are blocked too, because they can carry a private IPv4 address.
            within(Ipv6Addr::new(0x2000, 0, 0, 0, 0, 0, 0, 0), 3)
                && !within(Ipv6Addr::new(0x2001, 0, 0, 0, 0, 0, 0, 0), 23)
                && !within(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0), 32)
                && !within(Ipv6Addr::new(0x2002, 0, 0, 0, 0, 0, 0, 0), 16)
                && !within(Ipv6Addr::new(0x3fff, 0, 0, 0, 0, 0, 0, 0), 20)
        }
    }
}

pub(crate) async fn exchange(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    consumer: &Consumer,
    value: &SecretBytes,
    request: &FetchRequest,
) -> Option<(u16, String)> {
    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: bosund\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n",
        request.method, request.target, consumer.host,
    )
    .into_bytes();
    if let Some(ref body) = request.body {
        head.extend(format!("Content-Length: {}\r\n", body.len()).bytes());
        if !consumer.header.eq_ignore_ascii_case("content-type") {
            let json = serde_json::from_str::<Value>(body).is_ok();
            let kind = if json { "application/json" } else { "text/plain;charset=UTF-8" };
            head.extend(format!("Content-Type: {kind}\r\n").bytes());
        }
    }
    head.extend(consumer.header.bytes());
    head.extend(b": ");
    if !consumer.scheme.is_empty() {
        head.extend(consumer.scheme.bytes());
        head.push(b' ');
    }
    head.extend(value.as_bytes());
    head.extend(b"\r\n\r\n");
    let head = SecretBytes::new(head);
    stream.write_all(head.as_bytes()).await.ok()?;
    if let Some(ref body) = request.body {
        stream.write_all(body.as_bytes()).await.ok()?;
    }
    stream.flush().await.ok()?;

    let mut reader = BufReader::new(stream);
    let (status, body) = read_response(&mut reader, request.method == "HEAD").await?;
    let secret = SecretBytes::new(value.as_bytes().to_vec());
    // Screening a large body takes a while, so it runs outside the async threads.
    tokio::task::spawn_blocking(move || {
        (!contains_credential(&body, secret.as_bytes())).then(|| (status, String::from_utf8_lossy(&body).into_owned()))
    })
    .await
    .ok()?
}

async fn read_line(reader: &mut (impl AsyncBufReadExt + Unpin), budget: &mut usize) -> Option<String> {
    let mut line = Vec::new();
    let read = reader.take(*budget as u64).read_until(b'\n', &mut line).await.ok()?;
    *budget -= read;
    line.ends_with(b"\n").then(|| String::from_utf8_lossy(&line).trim_end().to_owned())
}

pub(crate) async fn read_response(reader: &mut (impl AsyncBufReadExt + Unpin), no_body: bool) -> Option<(u16, Vec<u8>)> {
    let mut budget = MAX_HEAD;
    loop {
        let status: u16 = read_line(reader, &mut budget).await?.strip_prefix("HTTP/1.")?.get(2..5)?.parse().ok()?;
        let (mut length, mut chunked) = (None, false);
        loop {
            let line = read_line(reader, &mut budget).await?;
            if line.is_empty() {
                break;
            }
            let (name, value) = line.split_once(':')?;
            match name.to_ascii_lowercase().as_str() {
                "content-length" => length = Some(value.trim().parse::<usize>().ok()?),
                "transfer-encoding" => chunked = value.to_ascii_lowercase().contains("chunked"),
                _ => {}
            }
        }
        if status < 200 {
            continue;
        }
        let mut body = Vec::new();
        if no_body || matches!(status, 204 | 304) {
            return Some((status, body));
        }
        if chunked {
            loop {
                let mut line = 1024;
                let size = read_line(reader, &mut line).await?;
                let size = usize::from_str_radix(size.split(';').next()?.trim(), 16).ok()?;
                if size == 0 {
                    return Some((status, body));
                }
                if size > MAX_BODY - body.len() {
                    return None;
                }
                let start = body.len();
                body.resize(start + size, 0);
                reader.read_exact(&mut body[start..]).await.ok()?;
                read_line(reader, &mut line).await?;
            }
        }
        if let Some(length) = length {
            if length > MAX_BODY {
                return None;
            }
            body.resize(length, 0);
            reader.read_exact(&mut body).await.ok()?;
        } else {
            reader.take(MAX_BODY as u64 + 1).read_to_end(&mut body).await.ok()?;
        }
        return (body.len() <= MAX_BODY).then_some((status, body));
    }
}

// ---- response screen ----

/// Length of a credential fragment that already counts as a leak.
const WINDOW: usize = 12;

struct Matcher {
    condensed: Vec<u8>,
    windows: Windows,
    condensed_windows: Vec<Windows>,
}

/// Fragments of one length, with a quick test on their first bytes.
struct Windows {
    width: usize,
    starts: Vec<bool>,
    set: HashSet<Vec<u8>>,
}

impl Windows {
    fn new(width: usize, fragments: impl Iterator<Item = Vec<u8>>) -> Self {
        let set: HashSet<Vec<u8>> = fragments.collect();
        let mut starts = vec![false; 1 << 16];
        for fragment in &set {
            starts[Self::start(fragment)] = true;
        }
        Self { width, starts, set }
    }

    fn start(bytes: &[u8]) -> usize {
        usize::from(bytes[0]) << 8 | bytes.get(1).map_or(0, |b| usize::from(*b))
    }

    fn found_in(&self, text: &[u8]) -> bool {
        text.windows(self.width).any(|w| self.starts[Self::start(w)] && self.set.contains(w))
    }
}

impl Matcher {
    fn new(secret: &[u8]) -> Self {
        let folded = secret.to_ascii_lowercase();
        let width = WINDOW.min(folded.len());
        let mut condensed: HashMap2 = HashMap2::new();
        for window in folded.windows(width) {
            let window = compact(window);
            if !window.is_empty() {
                condensed.entry(window.len()).or_default().push(window);
            }
        }
        Self {
            condensed: compact(&folded),
            windows: Windows::new(width, folded.windows(width).map(<[u8]>::to_vec)),
            condensed_windows: condensed.into_iter().map(|(width, set)| Windows::new(width, set.into_iter())).collect(),
        }
    }

    fn matches(&self, text: &[u8]) -> bool {
        let lower = text.to_ascii_lowercase();
        if self.windows.found_in(&lower) {
            return true;
        }
        let compacted = compact(&lower);
        (!self.condensed.is_empty()
            && self.condensed.len() < WINDOW
            && compacted.windows(self.condensed.len()).any(|w| w == self.condensed))
            || self.condensed_windows.iter().any(|windows| windows.found_in(&compacted))
    }
}

type HashMap2 = std::collections::HashMap<usize, Vec<Vec<u8>>>;

/// Drops what a response could put between the characters of a credential.
fn compact(text: &[u8]) -> Vec<u8> {
    text.iter().copied().filter(|b| b.is_ascii_graphic() && !b"-,:".contains(b)).collect()
}

/// Undoes JSON, HTML and percent escapes.
fn unescape(text: &[u8]) -> Vec<u8> {
    let json = replace(text, b'\\', |rest| {
        let plain = match rest.first()? {
            b'u' => return Some((5, char::from_u32(hex_number(rest.get(1..5)?)?)?)),
            b'b' => '\u{8}',
            b'f' => '\u{c}',
            b'n' => '\n',
            b'r' => '\r',
            b't' => '\t',
            c @ (b'"' | b'\\' | b'/') => char::from(*c),
            _ => return None,
        };
        Some((1, plain))
    });
    let html = replace(&json, b'&', |rest| {
        let end = |ok: fn(&u8) -> bool| rest.iter().skip(1).take_while(|b| ok(b)).count() + 1;
        if rest.first()? == &b'#' {
            let is_hex = matches!(rest.get(1), Some(b'x' | b'X'));
            let stop = if is_hex { 1 + end(u8::is_ascii_hexdigit).max(rest[2..].iter().take_while(|b| b.is_ascii_hexdigit()).count() + 1) } else { end(u8::is_ascii_digit) };
            let code = if is_hex { hex_number(&rest[2..stop])? } else { std::str::from_utf8(&rest[1..stop]).ok()?.parse().ok()? };
            return Some((stop + usize::from(rest.get(stop) == Some(&b';')), char::from_u32(code)?));
        }
        let stop = rest.iter().take(13).position(|b| *b == b';')?;
        let plain = match rest[..stop].to_ascii_lowercase().as_slice() {
            b"quot" => '"', b"apos" => '\'', b"amp" => '&', b"lt" => '<', b"gt" => '>', b"nbsp" => ' ',
            b"sol" => '/', b"bsol" => '\\', b"plus" => '+', b"colon" => ':', b"semi" => ';', b"equals" => '=',
            b"num" => '#', b"percnt" => '%', b"period" => '.', b"lowbar" => '_', b"hyphen" => '-', b"excl" => '!',
            b"dollar" => '$', b"ast" => '*', b"commat" => '@', b"comma" => ',', b"lpar" => '(', b"rpar" => ')',
            b"vert" => '|',
            _ => return None,
        };
        Some((stop + 1, plain))
    });
    replace(&html, b'%', |rest| Some((2, char::from_u32(hex_number(rest.get(..2)?)?)?)))
}

/// Replaces every escape that starts with `mark`. `read` returns its length after the mark.
fn replace(text: &[u8], mark: u8, read: impl Fn(&[u8]) -> Option<(usize, char)>) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        match (text[at] == mark).then(|| read(&text[at + 1..])).flatten() {
            Some((length, plain)) => {
                out.extend(plain.encode_utf8(&mut [0; 4]).bytes());
                at += 1 + length;
            }
            None => {
                out.push(text[at]);
                at += 1;
            }
        }
    }
    out
}

fn hex_number(digits: &[u8]) -> Option<u32> {
    let text = std::str::from_utf8(digits).ok().filter(|t| t.bytes().all(|b| b.is_ascii_hexdigit()))?;
    u32::from_str_radix(text, 16).ok()
}

/// Decodes digits of `bits` bits each, dropping an incomplete last byte.
fn decode(digits: &[u8], bits: u32, value: impl Fn(u8) -> u32) -> Vec<u8> {
    let (mut held, mut count, mut out) = (0u32, 0, Vec::with_capacity(digits.len()));
    for digit in digits {
        held = held << bits | value(*digit);
        count += bits;
        if count >= 8 {
            count -= 8;
            out.push((held >> count) as u8);
            held &= (1 << count) - 1;
        }
    }
    out
}

fn base64_digit(b: u8) -> u32 {
    match b {
        b'A'..=b'Z' => u32::from(b - b'A'),
        b'a'..=b'z' => u32::from(b - b'a') + 26,
        b'0'..=b'9' => u32::from(b - b'0') + 52,
        b'+' | b'-' => 62,
        _ => 63,
    }
}

/// Finds the credential, or a 12-character part of it, in plain, escaped, base64 or hex form.
fn contains_credential(body: &[u8], secret: &[u8]) -> bool {
    let matcher = Matcher::new(secret);
    let mut views: Vec<Vec<u8>> = vec![body.to_vec()];
    let spaced: Vec<u8> = body.iter().map(|b| if *b == b'+' { b' ' } else { *b }).collect();
    for text in [body, &spaced] {
        let once = unescape(text);
        views.push(unescape(&once));
        views.push(once);
    }
    views.sort();
    views.dedup();
    let width = WINDOW.min(compact(secret).len().max(1));
    for text in &views {
        if matcher.matches(text) {
            return true;
        }
        // A base64url "-" is data, so the text is also searched with its dashes in place.
        let mut encodings = vec![
            text.clone(),
            text.iter().copied().filter(|b| !b.is_ascii_whitespace()).collect(),
            compact(text),
        ];
        encodings.dedup();
        for encoded in &encodings {
            let base64 = encoded.split(|b| !(b.is_ascii_alphanumeric() || b"+/_-".contains(b)));
            for token in base64.filter(|t| t.len() >= (width * 4).div_ceil(3)) {
                for offset in 0..4 {
                    let decoded = decode(&token[offset..], 6, base64_digit);
                    if matcher.matches(&decoded) || matcher.matches(&unescape(&decoded)) {
                        return true;
                    }
                }
            }
            let hex = encoded.split(|b| !b.is_ascii_hexdigit());
            for token in hex.filter(|t| t.len() >= width * 2) {
                for offset in 0..2 {
                    let decoded = decode(&token[offset..], 4, |b| (b as char).to_digit(16).unwrap_or(0));
                    if matcher.matches(&decoded) || matcher.matches(&unescape(&decoded)) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "sk-Test_4f9a8b7c6d5e/Zq+12";

    fn consumer() -> Consumer {
        Consumer::parse(&json!({ "kind": "http", "host": "API.example.com", "header": "Authorization", "scheme": "Bearer" })).unwrap()
    }

    #[test]
    fn a_consumer_names_one_public_host_and_a_harmless_header() {
        assert_eq!(consumer().to_json()["host"], "api.example.com");
        for (host, header, scheme) in [
            ("localhost", "Authorization", ""), ("a.localhost", "Authorization", ""), ("x.internal", "Authorization", ""),
            ("127.0.0.1", "Authorization", ""), ("1.2", "Authorization", ""), ("a.0x7f", "Authorization", ""),
            ("example.com:8443", "Authorization", ""), ("user@example.com", "Authorization", ""),
            ("-a.example.com", "Authorization", ""), ("example.com", "Host", ""), ("example.com", "X-Forwarded-For", ""),
            ("example.com", "Proxy-Authorization", ""), ("example.com", "A\r\nB", ""), ("example.com", "Authorization", "Bearer x"),
        ] {
            let value = json!({ "kind": "http", "host": host, "header": header, "scheme": scheme });
            assert_eq!(Consumer::parse(&value), None, "{value}");
        }
    }

    #[test]
    fn requests_cannot_leave_the_origin() {
        let parse = |value: Value| FetchRequest::parse(value.as_object().unwrap());
        let ok = parse(json!({ "method": "POST", "path": "/v1/ü", "query": { "a b": "c&d" }, "body": "{}" })).unwrap();
        assert_eq!(ok.target, "/v1/%C3%BC?a%20b=c%26d");
        for bad in [
            json!({ "method": "GET", "path": "//evil.example" }), json!({ "method": "GET", "path": "https://evil.example" }),
            json!({ "method": "GET", "path": "/a\r\nX: y" }), json!({ "method": "GET", "path": "/a?b" }),
            json!({ "method": "GET", "path": "/\\evil" }), json!({ "method": "GET", "path": "/a", "body": "x" }),
            json!({ "method": "TRACE", "path": "/a" }), json!({ "method": "GET", "path": "/a", "query": { "a": 1 } }),
        ] {
            assert!(parse(bad.clone()).is_none(), "{bad}");
        }
    }

    #[test]
    fn only_public_addresses_are_reached() {
        for address in ["8.8.8.8", "2606:4700::1111"] {
            assert!(is_public(address.parse().unwrap()), "{address}");
        }
        for address in [
            "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.31.0.1", "192.168.1.1", "224.0.0.1",
            "255.255.255.255", "::1", "::ffff:127.0.0.1", "fe80::1", "fd00::1", "2002:7f00:1::", "2001:db8::1", "64:ff9b::7f00:1",
        ] {
            assert!(!is_public(address.parse().unwrap()), "{address}");
        }
    }

    #[test]
    fn echoes_of_the_credential_are_found() {
        let secret = SECRET.as_bytes();
        let base64 = |url: bool, pad: &str| {
            let table: &[u8] = if url {
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
            } else {
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
            };
            let text = format!("{pad}{SECRET}");
            let bits: String = text.bytes().map(|b| format!("{b:08b}")).collect();
            bits.as_bytes()
                .chunks(6)
                .map(|c| {
                    let digit = format!("{:0<6}", std::str::from_utf8(c).unwrap());
                    table[usize::from_str_radix(&digit, 2).unwrap()] as char
                })
                .collect::<String>()
        };
        let hex: String = secret.iter().map(|b| format!("{b:02x}")).collect();
        for echo in [
            SECRET.to_owned(),
            SECRET.to_uppercase(),
            "token 4f9a8b7c6d5e only".to_owned(),
            SECRET.chars().map(|c| format!("{c} ")).collect(),
            SECRET.chars().map(|c| format!("\\u{:04x}", c as u32)).collect(),
            SECRET.chars().map(|c| format!("&#x{:x};", c as u32)).collect(),
            SECRET.chars().map(|c| format!("&#{};", c as u32)).collect(),
            SECRET.replace('/', "&sol;").replace('+', "&plus;"),
            secret.iter().map(|b| format!("%{b:02X}")).collect(),
            base64(false, ""),
            base64(true, "a"),
            base64(false, "ab"),
            hex.clone(),
            hex.as_bytes().chunks(2).map(|c| format!("{}:", std::str::from_utf8(c).unwrap())).collect(),
        ] {
            assert!(contains_credential(format!("{{\"echo\":\"{echo}\"}}").as_bytes(), secret), "{echo}");
        }
        assert!(contains_credential(b"pin 1-2-3-4", b"1234"));
        let harmless = r#"{"models":[{"id":"gpt-6","created":1795590000}],"text":"\u4f60\u597d &amp; 100% sk-Test"}"#;
        assert!(!contains_credential(harmless.as_bytes(), secret));
        assert!(!contains_credential(b"", secret));
        assert!(!contains_credential("&#x".as_bytes(), secret));
    }

    async fn respond(response: &'static str, request: Value) -> (String, Option<(u16, String)>) {
        let (near, mut far) = tokio::io::duplex(1 << 16);
        let server = tokio::spawn(async move {
            far.write_all(response.as_bytes()).await.unwrap();
            far.shutdown().await.unwrap();
            let mut seen = String::new();
            far.read_to_string(&mut seen).await.unwrap();
            seen
        });
        let request = FetchRequest::parse(request.as_object().unwrap()).unwrap();
        let value = SecretBytes::new(SECRET.as_bytes().to_vec());
        let result = exchange(near, &consumer(), &value, &request).await;
        (server.await.unwrap(), result)
    }

    #[tokio::test]
    async fn the_credential_is_added_and_never_returned() {
        let get = || json!({ "method": "GET", "path": "/v1/me" });
        let (sent, reply) = respond("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi", get()).await;
        assert!(sent.starts_with("GET /v1/me HTTP/1.1\r\nHost: api.example.com\r\n"));
        assert!(sent.contains(&format!("\r\nAuthorization: Bearer {SECRET}\r\n")));
        assert_eq!(reply, Some((200, "hi".to_owned())));

        let chunked = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2;x=y\r\nde\r\n0\r\n\r\n";
        let (sent, reply) = respond(chunked, json!({ "method": "POST", "path": "/", "body": "{\"a\":1}" })).await;
        assert!(sent.contains("Content-Type: application/json\r\n") && sent.ends_with("\r\n\r\n{\"a\":1}"));
        assert_eq!(reply, Some((201, "abcde".to_owned())));

        // A redirect is reported, not followed.
        let (_, reply) = respond("HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\n\r\n", get()).await;
        assert_eq!(reply, Some((302, String::new())));
        let (_, reply) = respond("HTTP/1.1 400 Bad\r\n\r\nbad key sk-Test_4f9a8b7c6d5e/Zq+12", get()).await;
        assert_eq!(reply, None);
        let (_, reply) = respond("HTTP/1.1 200 OK\r\nContent-Length: 9999999\r\n\r\n", get()).await;
        assert_eq!(reply, None);
    }
}
