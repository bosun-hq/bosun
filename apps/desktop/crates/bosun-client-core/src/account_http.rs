//! Account service HTTP client (Email OTP sign-in, device enrollment, login methods, sign-out).
//! Uses `reqwest` with `rustls-tls`, zero ambient cookie jars, and no automatic redirects.

use std::time::Duration;

use bosun_crypto::{b64u, sha256_parts};
use reqwest::{Client, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use url::Url;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// One encrypted attachment upload may take minutes on a slow link (TypeScript uses the same bound).
const BLOB_TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);

/// Lifetime of one native OAuth attempt; mirrors `NATIVE_OAUTH_TTL_MS` in `apps/api/src/accounts.ts`.
pub const NATIVE_OAUTH_TTL_MS: u64 = 180_000;

/// Domain separator hashed in front of the poll secret (`oauthStateFromPollSecret` on the server).
const OAUTH_STATE_DOMAIN: &[u8] = b"bosun/oauth-state/v1";

/// Derives the public OAuth `state` from the 32 raw poll-secret bytes:
/// `b64url(sha256("bosun/oauth-state/v1" || secret))`. Only the state travels through the browser;
/// the secret is sent solely in the body of `POST /v0/auth/oauth/poll`.
pub fn oauth_state_from_poll_secret(secret: &[u8; 32]) -> String {
    b64u(&sha256_parts(&[OAUTH_STATE_DOMAIN, secret]))
}

/// Social sign-in providers accepted by `GET /v0/auth/oauth/start`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OAuthProvider {
    Github,
    Google,
}

impl OAuthProvider {
    /// Parses the exact wire name (`"github"` / `"google"`); anything else is rejected.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "github" => Some(Self::Github),
            "google" => Some(Self::Google),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Github => "github",
            Self::Google => "google",
        }
    }
}

/// One answer of `POST /v0/auth/oauth/poll`.
pub enum OAuthPollOutcome {
    /// `202`: the user has not finished authorizing in the browser yet.
    Pending,
    /// `200`: authorization finished; the single-use entry was consumed and a session cookie issued.
    SignedIn(AccountSession),
}

impl std::fmt::Debug for OAuthPollOutcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Pending => f.write_str("Pending"),
            Self::SignedIn(session) => f
                .debug_struct("SignedIn")
                .field("user_id", &session.user_id)
                .field("email", &session.email)
                .field("session_cookie", &"<redacted>")
                .finish(),
        }
    }
}

#[derive(Serialize)]
struct OAuthPollBody<'a> {
    #[serde(rename = "pollSecret")]
    poll_secret: &'a str,
}

#[derive(Serialize)]
struct OAuthExchangeBody<'a> {
    code: &'a str,
    state: &'a str,
    #[serde(rename = "pollSecret")]
    poll_secret: &'a str,
}

#[derive(Debug, Error)]
pub enum AccountHttpError {
    #[error("Invalid account base URL: {0}")]
    InvalidUrl(String),
    #[error("HTTP transport error: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("Account service returned HTTP {status}: {message}")]
    HttpStatus { status: u16, message: String },
    #[error("Invalid JSON response from account service: {0}")]
    InvalidJson(String),
    #[error("Missing session cookie in sign-in response")]
    MissingSessionCookie,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthProviders {
    #[serde(default)]
    pub email: bool,
    #[serde(default)]
    pub github: bool,
    #[serde(default)]
    pub google: bool,
    #[serde(default)]
    pub passkey: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountSession {
    pub user_id: String,
    pub email: String,
    pub session_cookie: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub account_id: String,
    pub user_id: Option<String>,
    pub email: Option<String>,
    #[serde(default)]
    pub sponsor_online: bool,
    #[serde(default)]
    pub sponsor_reachable: bool,
    #[serde(default)]
    pub pair_v1: bool,
    #[serde(default)]
    pub has_passphrase_vault: bool,
}

pub const FALLBACK_SERVICE_ORIGIN: &str = "https://relay.bosun.sh";

/// Resolves default `(http_origin, ws_url)` from an optional build-time override (validated via
/// `normalize_service_endpoints`), falling back to `FALLBACK_SERVICE_ORIGIN` only when unset.
pub fn resolve_default_service_endpoints(
    override_raw: Option<&str>,
) -> Result<(String, String), AccountHttpError> {
    match override_raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => normalize_service_endpoints(raw),
        None => normalize_service_endpoints(FALLBACK_SERVICE_ORIGIN),
    }
}

/// Returns compile-time configured default `(http_origin, ws_url)` from `BOSUN_DEFAULT_API_ORIGIN`
/// (or `BOSUN_DEFAULT_ACCOUNT_URL` / `BOSUN_DEFAULT_RELAY_URL`), falling back to `relay.bosun.sh`
/// only when no build-time endpoint was configured.
pub fn default_service_endpoints() -> (String, String) {
    let compile_override = option_env!("BOSUN_DEFAULT_API_ORIGIN")
        .or(option_env!("BOSUN_DEFAULT_ACCOUNT_URL"))
        .or(option_env!("BOSUN_DEFAULT_RELAY_URL"));
    resolve_default_service_endpoints(compile_override)
        .expect("build-time default Bosun service origin must be a valid URL")
}

/// Normalizes a user-specified Bosun service URL (`https://...`, `wss://...`, loopback `http://`/`ws://`,
/// or bare host) into a canonical `(http_origin, ws_url)` pair.
pub fn normalize_service_endpoints(raw: &str) -> Result<(String, String), AccountHttpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AccountHttpError::InvalidUrl(
            "Service URL cannot be empty".into(),
        ));
    }
    let with_scheme = if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("ws://")
        || trimmed.starts_with("wss://")
    {
        trimmed.to_owned()
    } else {
        format!("https://{trimmed}")
    };
    let parsed =
        Url::parse(&with_scheme).map_err(|e| AccountHttpError::InvalidUrl(e.to_string()))?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(AccountHttpError::InvalidUrl(
            "Service URL must not include credentials, query parameters, or fragments".into(),
        ));
    }
    let is_loopback = matches!(
        parsed.host(),
        Some(url::Host::Ipv4(ip)) if ip.is_loopback()
    ) || matches!(parsed.host_str(), Some("localhost" | "::1" | "[::1]"));
    let (http_scheme, ws_scheme) = match parsed.scheme() {
        "https" | "wss" => ("https", "wss"),
        "http" | "ws" if is_loopback => ("http", "ws"),
        "http" | "ws" => {
            return Err(AccountHttpError::InvalidUrl(
                "Plaintext http:// or ws:// is only permitted for loopback hosts".into(),
            ));
        }
        other => {
            return Err(AccountHttpError::InvalidUrl(format!(
                "Unsupported service URL scheme: {other}"
            )));
        }
    };
    let host = parsed
        .host_str()
        .ok_or_else(|| AccountHttpError::InvalidUrl("Service URL is missing a host".into()))?;
    let port_suffix = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    let http_origin = format!("{http_scheme}://{host}{port_suffix}");
    let ws_path = match parsed.path() {
        "" | "/" => "/ws",
        other => other,
    };
    let ws_url = format!("{ws_scheme}://{host}{port_suffix}{ws_path}");
    Ok((http_origin, ws_url))
}

/// An answer of the sign-in method routes. A refusal is an answer too: the page words it.
#[derive(Clone)]
pub struct LoginMethodsReply {
    pub status: u16,
    pub body: Value,
    pub retry_after: Option<u64>,
    /// The session cookie a fresh sign-in or a changed address came with.
    pub session: Option<String>,
}

/// Stateless HTTP client for Bosun `apps/account` authentication and enrollment routes.
#[derive(Debug, Clone)]
pub struct AccountHttpClient {
    base_url: Url,
    origin: String,
    http: Client,
}

/// Proves which device sent one `POST`, like `createDeviceHttpAuthHeader` in `packages/crypto/src/better-upload-client.ts`.
#[allow(clippy::too_many_arguments)]
fn device_authorization(
    origin: &str,
    path: &str,
    account: &str,
    device: &str,
    sign_seed: &[u8; 32],
    body: &[u8],
    ts: i64,
    nonce: &str,
) -> Result<String, AccountHttpError> {
    let digest = bosun_crypto::sha256(
        &bosun_crypto::canonical_bytes(&json!({
            "v": 0, "t": "http_device_auth", "origin": origin, "method": "POST", "path": path,
            "account": account, "device": device, "ts": ts, "nonce": nonce,
            "bodySha256": bosun_crypto::b64u(&bosun_crypto::sha256(body)),
        }))
        .map_err(|e| AccountHttpError::InvalidJson(e.to_string()))?,
    );
    let proof = json!({
        "v": 0, "account": account, "device": device, "ts": ts, "nonce": nonce,
        "sig": bosun_crypto::b64u(&bosun_crypto::ed25519_sign(sign_seed, &digest)),
    });
    Ok(format!("Bosun-Device {}", bosun_crypto::b64u(proof.to_string().as_bytes())))
}

impl AccountHttpClient {
    pub fn new(base_url: &str) -> Result<Self, AccountHttpError> {
        let parsed =
            Url::parse(base_url).map_err(|e| AccountHttpError::InvalidUrl(e.to_string()))?;
        if !matches!(parsed.scheme(), "https" | "http") || parsed.host().is_none() {
            return Err(AccountHttpError::InvalidUrl(
                "Account URL must be http(s) with a valid host".into(),
            ));
        }
        let origin = parsed.origin().ascii_serialization();
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(DEFAULT_TIMEOUT)
            .user_agent("BosunDesktop/0.1")
            .build()?;
        Ok(Self {
            base_url: parsed,
            origin,
            http,
        })
    }

    pub fn base_url(&self) -> &Url {
        &self.base_url
    }

    fn endpoint(&self, path: &str) -> Result<Url, AccountHttpError> {
        self.base_url
            .join(path)
            .map_err(|e| AccountHttpError::InvalidUrl(e.to_string()))
    }

    /// `GET /v0/auth/providers`
    pub async fn fetch_auth_providers(&self) -> Result<AuthProviders, AccountHttpError> {
        let url = self.endpoint("/v0/auth/providers")?;
        let resp = self
            .http
            .get(url)
            .header(header::ACCEPT, "application/json")
            .send()
            .await?;
        parse_json_response(resp).await
    }

    /// `GET /v0/auth/providers`, read the way the web client's `fetchProviders` reads it: email
    /// sign-in counts as enabled unless the server says `false`, social providers only on `true`.
    pub async fn fetch_sign_in_providers(&self) -> Result<AuthProviders, AccountHttpError> {
        let url = self.endpoint("/v0/auth/providers")?;
        let resp = self
            .http
            .get(url)
            .header(header::ACCEPT, "application/json")
            .send()
            .await?;
        let body: Value = parse_json_response(resp).await?;
        if !body.is_object() {
            return Err(AccountHttpError::InvalidJson(
                "Auth providers response is not an object".into(),
            ));
        }
        let flag = |name: &str| body.get(name).and_then(Value::as_bool);
        Ok(AuthProviders {
            email: flag("email") != Some(false),
            github: flag("github") == Some(true),
            google: flag("google") == Some(true),
            passkey: flag("passkey") == Some(true),
        })
    }

    /// Browser entry point of the native OAuth flow: `GET /v0/auth/oauth/start?provider=..&state=..`.
    /// `return_port` names the loopback port that receives the one-time code; without it the service
    /// asks the person to confirm and answers the poll.
    pub fn oauth_start_url(
        &self,
        provider: OAuthProvider,
        state: &str,
        return_port: Option<u16>,
    ) -> Result<Url, AccountHttpError> {
        let mut url = self.endpoint("/v0/auth/oauth/start")?;
        url.query_pairs_mut()
            .append_pair("provider", provider.as_str())
            .append_pair("state", state);
        if let Some(port) = return_port {
            url.query_pairs_mut().append_pair("return", &port.to_string());
        }
        Ok(url)
    }

    /// The page a browser rests on once the app holds the code.
    pub fn oauth_done_url(&self) -> Result<Url, AccountHttpError> {
        self.endpoint("/v0/auth/oauth/done")
    }

    /// `POST /v0/auth/oauth/exchange`: redeems the one-time code the browser brought to this machine.
    pub async fn exchange_oauth_code(
        &self,
        code: &str,
        state: &str,
        poll_secret: &str,
    ) -> Result<OAuthPollOutcome, AccountHttpError> {
        let body = serde_json::to_vec(&OAuthExchangeBody { code, state, poll_secret })
            .map_err(|e| AccountHttpError::InvalidJson(e.to_string()))?;
        self.collect_oauth_session("/v0/auth/oauth/exchange", body).await
    }

    /// `POST /v0/auth/oauth/poll` with `{ pollSecret }`. The route only answers requests carrying an
    /// allowlisted `Origin`, so this sends the account service's own origin like every other POST here.
    pub async fn poll_oauth_sign_in(
        &self,
        poll_secret: &str,
    ) -> Result<OAuthPollOutcome, AccountHttpError> {
        let body = serde_json::to_vec(&OAuthPollBody { poll_secret })
            .map_err(|e| AccountHttpError::InvalidJson(e.to_string()))?;
        self.collect_oauth_session("/v0/auth/oauth/poll", body).await
    }

    async fn collect_oauth_session(
        &self,
        path: &str,
        body: Vec<u8>,
    ) -> Result<OAuthPollOutcome, AccountHttpError> {
        let url = self.endpoint(path)?;
        let resp = self
            .http
            .post(url)
            .header(header::ACCEPT, "application/json")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, &self.origin)
            .body(body)
            .send()
            .await?;
        if resp.status().as_u16() == 202 {
            return Ok(OAuthPollOutcome::Pending);
        }
        let session_cookie = extract_session_cookie(resp.headers());
        let body: Value = parse_json_response(resp).await?;
        if body.get("status").and_then(Value::as_str) != Some("ok") {
            return Err(AccountHttpError::InvalidJson(
                "Unexpected OAuth poll response".into(),
            ));
        }
        let field = |pointer: &str| {
            body.pointer(pointer)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let user_id = field("/user/id")
            .ok_or_else(|| AccountHttpError::InvalidJson("Missing user id".into()))?;
        let email = field("/user/email")
            .ok_or_else(|| AccountHttpError::InvalidJson("Missing user email".into()))?;
        let session_cookie = session_cookie.ok_or(AccountHttpError::MissingSessionCookie)?;
        Ok(OAuthPollOutcome::SignedIn(AccountSession {
            user_id,
            email,
            session_cookie,
        }))
    }

    /// `POST /api/auth/email-otp/send-verification-otp`
    pub async fn send_email_otp(&self, email: &str) -> Result<(), AccountHttpError> {
        let url = self.endpoint("/api/auth/email-otp/send-verification-otp")?;
        let resp = self
            .http
            .post(url)
            .header(header::ACCEPT, "application/json")
            .header(header::ORIGIN, &self.origin)
            .json(&json!({ "email": email, "type": "sign-in" }))
            .send()
            .await?;
        ensure_success(resp).await?;
        Ok(())
    }

    /// `POST /api/auth/sign-in/email-otp`
    pub async fn verify_email_otp(
        &self,
        email: &str,
        otp: &str,
    ) -> Result<AccountSession, AccountHttpError> {
        let url = self.endpoint("/api/auth/sign-in/email-otp")?;
        let resp = self
            .http
            .post(url)
            .header(header::ACCEPT, "application/json")
            .header(header::ORIGIN, &self.origin)
            .json(&json!({ "email": email, "otp": otp }))
            .send()
            .await?;
        let session_cookie = extract_session_cookie(resp.headers());
        let body: Value = parse_json_response(resp).await?;
        let user_id = body
            .pointer("/user/id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let resolved_email = body
            .pointer("/user/email")
            .and_then(Value::as_str)
            .unwrap_or(email)
            .to_owned();
        let session_cookie = session_cookie.ok_or(AccountHttpError::MissingSessionCookie)?;
        Ok(AccountSession {
            user_id,
            email: resolved_email,
            session_cookie,
        })
    }

    /// `GET /v0/accounts` (returns `None` if authenticated user has not enrolled a Bosun account yet).
    pub async fn get_account(
        &self,
        session_cookie: &str,
    ) -> Result<Option<AccountProfile>, AccountHttpError> {
        let url = self.endpoint("/v0/accounts")?;
        let resp = self
            .http
            .get(url)
            .header(header::ACCEPT, "application/json")
            .header(header::COOKIE, session_cookie)
            .send()
            .await?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        let body: Value = parse_json_response(resp).await?;
        if body.is_null() {
            return Ok(None);
        }
        let Some(account_id) = body.get("accountId").and_then(Value::as_str) else {
            return Ok(None);
        };
        let sponsor_online = body
            .get("sponsorOnline")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let sponsor_reachable = body
            .get("sponsorReachable")
            .and_then(Value::as_bool)
            .unwrap_or(sponsor_online);
        let pair_v1 = body
            .get("pairV1")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let has_passphrase_vault = body
            .get("vaults")
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|v| v.get("slot").and_then(Value::as_str) == Some("passphrase"))
            });
        Ok(Some(AccountProfile {
            account_id: account_id.to_owned(),
            user_id: body
                .get("userId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            email: body.get("email").and_then(Value::as_str).map(str::to_owned),
            sponsor_online,
            sponsor_reachable,
            pair_v1,
            has_passphrase_vault,
        }))
    }

    /// `POST /v0/accounts` with signed genesis device-list entry.
    pub async fn bind_first_device(
        &self,
        session_cookie: &str,
        genesis_entry: &Value,
    ) -> Result<String, AccountHttpError> {
        let url = self.endpoint("/v0/accounts")?;
        let resp = self
            .http
            .post(url)
            .header(header::ACCEPT, "application/json")
            .header(header::ORIGIN, &self.origin)
            .header(header::COOKIE, session_cookie)
            .json(genesis_entry)
            .send()
            .await?;
        let body: Value = parse_json_response(resp).await?;
        body.get("accountId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| AccountHttpError::InvalidJson("Missing accountId".into()))
    }

    /// `POST /v0/join-announcements` (relay returns 204 No Content on success).
    pub async fn announce_join(
        &self,
        session_cookie: &str,
        announcement: &Value,
    ) -> Result<(), AccountHttpError> {
        let url = self.endpoint("/v0/join-announcements")?;
        let resp = self
            .http
            .post(url)
            .header(header::ACCEPT, "application/json")
            .header(header::ORIGIN, &self.origin)
            .header(header::COOKIE, session_cookie)
            .json(announcement)
            .send()
            .await?;
        ensure_success(resp).await?;
        Ok(())
    }

    /// Posts one JSON body that this device signed (`Authorization: Bosun-Device …`), and answers the status with what came back.
    pub async fn post_signed(
        &self,
        path: &str,
        account: &str,
        device: &str,
        sign_seed: &[u8; 32],
        body: &Value,
    ) -> Result<(u16, Value), AccountHttpError> {
        let body = body.to_string().into_bytes();
        let nonce = bosun_crypto::b64u(&bosun_crypto::random_bytes::<24>());
        let ts = chrono::Utc::now().timestamp_millis();
        let authorization = device_authorization(&self.origin, path, account, device, sign_seed, &body, ts, &nonce)?;
        let resp = self
            .http
            .post(self.endpoint(path)?)
            .header(header::ACCEPT, "application/json")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ORIGIN, &self.origin)
            .header(header::AUTHORIZATION, authorization)
            .body(body)
            .send()
            .await?;
        let status = resp.status().as_u16();
        let text = resp.text().await?;
        // A server without the route answers with something else than JSON.
        Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
    }

    /// `/v0/account/login-methods{operation}`: `GET` without an operation, `POST` with one.
    pub async fn login_methods(
        &self,
        operation: &str,
        session_cookie: Option<&str>,
        body: Option<&Value>,
    ) -> Result<LoginMethodsReply, AccountHttpError> {
        let url = self.endpoint(&format!("/v0/account/login-methods{operation}"))?;
        let mut request = if operation.is_empty() {
            self.http.get(url)
        } else {
            self.http.post(url).json(body.unwrap_or(&json!({})))
        }
        .header(header::ACCEPT, "application/json")
        .header(header::ORIGIN, &self.origin);
        if let Some(cookie) = session_cookie {
            request = request.header(header::COOKIE, cookie);
        }
        let resp = request.send().await?;
        let status = resp.status().as_u16();
        let retry_after = resp
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()?.parse().ok());
        let session = extract_session_cookie(resp.headers())
            .filter(|c| resp.status().is_success() && c.contains("better-auth.session_token="));
        let text = resp.text().await?;
        Ok(LoginMethodsReply {
            status,
            // A server without these routes answers with something else than JSON.
            body: serde_json::from_str(&text).unwrap_or(Value::Null),
            retry_after,
            session,
        })
    }

    /// `POST /api/auth/sign-out`
    /// Origin (`scheme://host[:port]`) this client talks to.
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// Uploads one sealed (already encrypted) blob to the URL a `blob_put_ticket` reply named.
    ///
    /// The URL must be `{origin}/v0/blobs/{blob}` on this client's own origin with no query: the
    /// ticket is a bearer credential and is never sent anywhere else. Redirects are not followed.
    /// Returns once the service answers `201`.
    pub async fn put_blob(
        &self,
        url: &str,
        blob: &str,
        ticket: &str,
        ciphertext: Vec<u8>,
    ) -> Result<(), AccountHttpError> {
        let parsed = Url::parse(url).map_err(|e| AccountHttpError::InvalidUrl(e.to_string()))?;
        if parsed.origin().ascii_serialization() != self.origin
            || parsed.path() != format!("/v0/blobs/{blob}")
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(AccountHttpError::InvalidUrl(
                "blob upload URL is not on the account service".into(),
            ));
        }
        let resp = self
            .http
            .put(parsed)
            .timeout(BLOB_TRANSFER_TIMEOUT)
            .header(header::AUTHORIZATION, format!("Bosun-Ticket {ticket}"))
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .body(ciphertext)
            .send()
            .await?;
        let status = resp.status().as_u16();
        if status != 201 {
            return Err(AccountHttpError::HttpStatus {
                status,
                message: "blob upload was not accepted".into(),
            });
        }
        Ok(())
    }

    pub async fn sign_out(&self, session_cookie: &str) -> Result<(), AccountHttpError> {
        let url = self.endpoint("/api/auth/sign-out")?;
        let resp = self
            .http
            .post(url)
            .header(header::ACCEPT, "application/json")
            .header(header::ORIGIN, &self.origin)
            .header(header::COOKIE, session_cookie)
            .json(&json!({}))
            .send()
            .await?;
        ensure_success(resp).await?;
        Ok(())
    }
}

/// Why an object download did not produce the expected ciphertext.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobDownloadError {
    /// The storage answered 404 / 410: the object is gone or the link expired.
    NotFound,
    /// The answer was not exactly the announced number of bytes.
    Integrity,
    /// Connection failure, timeout, or any other refusal.
    Transfer,
}

/// Downloads one ciphertext object from the presigned URL the relay issued (`blob_get_url`).
///
/// `url` must already have passed `validate_blob_download_url`. No cookie, credential or other
/// header is attached: the link itself is the only authorization, and redirects are refused so it
/// cannot be bounced to another host. The body must be exactly `expected_len` bytes; more is cut
/// off as soon as it is seen instead of being buffered.
pub async fn download_presigned_blob(
    url: Url,
    expected_len: usize,
) -> Result<Vec<u8>, BlobDownloadError> {
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(BLOB_TRANSFER_TIMEOUT)
        .user_agent("BosunDesktop/0.1")
        .build()
        .map_err(|_| BlobDownloadError::Transfer)?;
    let mut resp = http
        .get(url)
        .send()
        .await
        .map_err(|_| BlobDownloadError::Transfer)?;
    let status = resp.status().as_u16();
    if status == 404 || status == 410 {
        return Err(BlobDownloadError::NotFound);
    }
    if status != 200 {
        return Err(BlobDownloadError::Transfer);
    }
    if resp
        .content_length()
        .is_some_and(|declared| declared != expected_len as u64)
    {
        return Err(BlobDownloadError::Integrity);
    }
    let mut ciphertext = Vec::with_capacity(expected_len);
    while let Some(chunk) = resp.chunk().await.map_err(|_| BlobDownloadError::Transfer)? {
        if chunk.len() > expected_len - ciphertext.len() {
            return Err(BlobDownloadError::Integrity);
        }
        ciphertext.extend_from_slice(&chunk);
    }
    if ciphertext.len() != expected_len {
        return Err(BlobDownloadError::Integrity);
    }
    Ok(ciphertext)
}

fn extract_session_cookie(headers: &header::HeaderMap) -> Option<String> {
    let mut cookies = Vec::new();
    for val in headers.get_all(header::SET_COOKIE) {
        if let Ok(text) = val.to_str()
            && let Some(pair) = text.split(';').next()
            && !pair.trim().is_empty()
        {
            cookies.push(pair.trim().to_owned());
        }
    }
    if cookies.is_empty() {
        None
    } else {
        Some(cookies.join("; "))
    }
}

async fn ensure_success(resp: reqwest::Response) -> Result<reqwest::Response, AccountHttpError> {
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    Err(AccountHttpError::HttpStatus {
        status,
        message: text,
    })
}

async fn parse_json_response<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
) -> Result<T, AccountHttpError> {
    let resp = ensure_success(resp).await?;
    let text = resp.text().await?;
    serde_json::from_str(&text).map_err(|e| AccountHttpError::InvalidJson(e.to_string()))
}

#[cfg(test)]
mod signed_request_tests {
    use super::*;

    #[test]
    fn a_signed_request_is_what_the_typescript_clients_send() {
        let expected = "Bosun-Device eyJ2IjowLCJhY2NvdW50IjoiYWNjdF9hIiwiZGV2aWNlIjoiZGV2X2EiLCJ0cyI6MTcwMDAwMDAwMDAwMCwibm9uY2UiOiJBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQSIsInNpZyI6InRLTWxuaEc4QXJ1WGNqVnZkUHQ2UmpiaTd4X2F3SmZfYlF0ZUZibmgyS0Z4VUV3T2wteVR5V1l1ckVTcnA1LWpSd3dMMGcxRnJDUEZsZXZsS1hJd0NRIn0";
        let nonce = "A".repeat(32);
        let made = device_authorization(
            "https://api.test", "/v0/cloud-machines", "acct_a", "dev_a", &[7; 32], br#"{"op":"list"}"#, 1_700_000_000_000, &nonce,
        )
        .unwrap();
        let open = |header: &str| {
            serde_json::from_slice::<Value>(&bosun_crypto::from_b64u(header.strip_prefix("Bosun-Device ").unwrap()).unwrap()).unwrap()
        };
        assert_eq!(open(&made), open(expected));
    }
}
