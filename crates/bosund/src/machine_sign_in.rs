//! Signing in on this machine to find the account it should join, in a browser or with a code sent
//! by email. Counterpart of `apps/bosund/src/machine-sign-in.ts`.

use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use crate::crypto::{b64u, from_b64u, is_account_id};
use crate::pairing::{is_loopback, now_ms, PairError};
use crate::secret_fetch::{connect_tls, read_response};
use crate::upgrade::ParsedRelayUrl;

const TIMEOUT: Duration = Duration::from_secs(30);

type Result<T> = std::result::Result<T, PairError>;

/// The account that signed in. The session can only announce this machine to it.
pub(crate) struct SignedIn {
    pub(crate) account: String,
    session: String,
}

impl SignedIn {
    fn parse(answer: &Value) -> Result<Self> {
        match (answer["account"].as_str(), answer["session"].as_str()) {
            (Some(account), Some(session)) if is_account_id(account) && is_token(session) => {
                Ok(Self { account: account.to_owned(), session: session.to_owned() })
            }
            _ => Err(PairError::invalid("invalid machine sign-in response from the relay")),
        }
    }

    /// Asks the account's other devices to approve this machine in the room `rv`.
    pub(crate) async fn announce(&self, relay: &ParsedRelayUrl, device: &str, rv: &[u8], expires_at: i64) -> Result<()> {
        let body = json!({
            "v": 0, "t": "join_announce", "role": "machine", "device": device, "rv": b64u(rv), "expiresAt": expires_at,
        });
        post(relay, "/v0/join-announcements", &body, Some(&self.session)).await.map(drop)
    }
}

pub(crate) async fn start_email(relay: &ParsedRelayUrl, device: &str, email: &str) -> Result<()> {
    post(relay, "/v0/machine-sign-in/email/start", &json!({ "device": device, "email": email }), None).await.map(drop)
}

pub(crate) async fn verify_email(relay: &ParsedRelayUrl, device: &str, email: &str, otp: &str) -> Result<SignedIn> {
    let body = json!({ "device": device, "email": email, "otp": otp });
    SignedIn::parse(&post(relay, "/v0/machine-sign-in/email/verify", &body, None).await?)
}

/// Uses up the one-time ticket that the account service gave to a machine it made.
pub(crate) async fn redeem_ticket(relay: &ParsedRelayUrl, device: &str, ticket: &str) -> Result<SignedIn> {
    if !is_token(ticket) {
        return Err(PairError::invalid("invalid sign-in ticket"));
    }
    SignedIn::parse(&post(relay, "/v0/machine-sign-in/ticket", &json!({ "device": device, "ticket": ticket }), None).await?)
}

/// Shows a code to enter in a browser, then waits until it was.
pub(crate) async fn in_browser(relay: &ParsedRelayUrl, device: &str, out: impl Fn(&str)) -> Result<SignedIn> {
    let start = post(relay, "/v0/machine-sign-in/start", &json!({ "device": device }), None).await?;
    let code = start["userCode"].as_str().filter(|c| c.len() == 10 && c.bytes().all(|b| matches!(b, b'0'..=b'9' | b'A'..=b'F')));
    let poll = start["poll"].as_str().filter(|poll| is_token(poll));
    let interval = start["intervalMs"].as_i64().filter(|ms| (1_000..=30_000).contains(ms));
    let (Some(code), Some(poll), Some(interval), Some(expires_at)) = (code, poll, interval, start["expiresAt"].as_i64()) else {
        return Err(PairError::invalid("invalid machine sign-in challenge from the relay"));
    };
    out(&format!("Open {}/admin/machine-sign-in and enter code {code}.\n", relay.http_origin()));
    let deadline = expires_at.min(now_ms() + 300_000);
    while now_ms() + interval < deadline {
        tokio::time::sleep(Duration::from_millis(interval as u64)).await;
        let answer = post(relay, "/v0/machine-sign-in/poll", &json!({ "poll": poll }), None).await?;
        if answer["pending"] != true {
            return SignedIn::parse(&answer);
        }
    }
    Err(PairError::new("expired", "the sign-in code expired, try again"))
}

fn is_token(text: &str) -> bool {
    text.len() == 43 && from_b64u(text).is_ok()
}

async fn post(relay: &ParsedRelayUrl, path: &str, body: &Value, session: Option<&str>) -> Result<Value> {
    let answer = tokio::time::timeout(TIMEOUT, async {
        let (host, port) = relay.host_and_effective_port();
        let stream = TcpStream::connect((host.trim_matches(['[', ']']), port)).await.ok()?;
        if is_loopback(relay) && relay.scheme == "ws" {
            exchange(stream, relay, path, body, session).await
        } else {
            exchange(connect_tls(host, stream).await?, relay, path, body, session).await
        }
    });
    let Some((status, body)) = answer.await.ok().flatten() else {
        return Err(PairError::new("unreachable", format!("could not reach {}", relay.http_origin())));
    };
    let answer = serde_json::from_slice::<Value>(&body).ok();
    match status {
        204 => Ok(json!({})),
        200..=299 => answer.ok_or_else(|| PairError::new("sign_in_unavailable", "this relay does not support machine sign-in")),
        _ => {
            let code = answer.as_ref().and_then(|answer| answer["error"].as_str()).unwrap_or("sign_in_unavailable");
            let message = match code {
                "no_sponsor" => "open Bosun on a device that is signed in already and try again",
                "expired" => "the sign-in or pairing code expired, run this command again",
                "invalid_code" => "the verification code is invalid or expired",
                "no_account" => "this email has no Bosun account yet, sign in on your phone or desktop first",
                "sign_in_unavailable" => "this relay does not support machine sign-in",
                _ => "machine sign-in failed, run this command again",
            };
            Err(PairError::new(code, message))
        }
    }
}

async fn exchange(
    mut stream: impl AsyncRead + AsyncWrite + Unpin,
    relay: &ParsedRelayUrl,
    path: &str,
    body: &Value,
    session: Option<&str>,
) -> Option<(u16, Vec<u8>)> {
    let origin = relay.http_origin();
    let host = origin.split_once("://")?.1;
    let body = body.to_string();
    let authorization = session.map(|session| format!("Authorization: BosunMachine {session}\r\n")).unwrap_or_default();
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n{authorization}\r\n{body}",
        body.len(),
    );
    stream.write_all(request.as_bytes()).await.ok()?;
    stream.flush().await.ok()?;
    read_response(&mut BufReader::new(stream), false).await
}
