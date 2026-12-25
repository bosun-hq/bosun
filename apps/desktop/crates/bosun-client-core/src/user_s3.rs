//! The account's own S3 bucket (`docs/protocol.md` §3.6.1): what its settings may be, and signed requests to it.
//! The rules are those of `packages/crypto/src/s3-config.ts` and `s3-client.ts`, so every client takes the same settings.

use std::fmt::{self, Write as _};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use bosun_crypto::{
    BlobReference, blob_ciphertext_bytes, canonical_bytes, hmac_sha256, is_user_s3_storage_id, normalize_s3_prefix,
    open_blob, s3_object_key, seal_blob, sha256,
};
use chrono::{DateTime, Utc};
use reqwest::{Client, Method, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

use crate::state::StorageConfigView;

const MAX_ENDPOINT_BYTES: usize = 512;
const MAX_VALUE_BYTES: usize = 16 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);
/// For the small object of a test.
const TEST_TIMEOUT: Duration = Duration::from_secs(30);
const RETRIES: u32 = 2;
const RETRY_BASE: Duration = Duration::from_millis(250);

/// Why a setting or a request was refused. The codes are those of the TypeScript client, which has the words for them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("{code}")]
pub struct S3Error {
    pub code: &'static str,
    retryable: bool,
}

impl S3Error {
    pub const INVALID_CONFIG: Self = fail("invalid_config");
}

const fn fail(code: &'static str) -> S3Error {
    S3Error { code, retryable: false }
}

const fn passing(code: &'static str) -> S3Error {
    S3Error { code, retryable: true }
}

/// `settings.storage.s3` of the account.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserS3Config {
    v: u8,
    pub storage_id: String,
    pub enabled: bool,
    pub provider: String,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
    pub allow_insecure_local: bool,
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_rotated_at: Option<u64>,
}

impl fmt::Debug for UserS3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UserS3Config").field("storage_id", &self.storage_id).field("enabled", &self.enabled).finish_non_exhaustive()
    }
}

/// What a person types into the form.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3Draft {
    pub provider: String,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
    pub allow_insecure_local: bool,
}

impl fmt::Debug for S3Draft {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("S3Draft")
    }
}

impl UserS3Config {
    /// Reads a setting that some client wrote. Fields that this version does not know are ignored.
    pub fn read(value: &Value) -> Result<Self, S3Error> {
        Self::deserialize(value).map_err(|_| fail("invalid_config"))?.checked()
    }

    /// The setting that `draft` makes of `saved`. A bucket that stays the same keeps its id, so that old files still open.
    /// With `rotate_only`, nothing but the keys changes.
    pub fn from_draft(draft: S3Draft, saved: Option<&Self>, rotate_only: bool, now: u64) -> Result<Self, S3Error> {
        let access_key_id = draft.access_key_id.trim().to_owned();
        if rotate_only {
            let saved = saved.ok_or(fail("invalid_config"))?.clone();
            return Self { access_key_id, secret_access_key: draft.secret_access_key, updated_at: now, key_rotated_at: Some(now), ..saved }
                .checked();
        }
        let mut config = Self {
            v: 1,
            storage_id: bosun_crypto::generate_storage_id(),
            enabled: saved.is_none_or(|saved| saved.enabled),
            provider: draft.provider,
            endpoint: draft.endpoint.trim().to_owned(),
            region: draft.region.trim().to_owned(),
            bucket: draft.bucket.trim().to_owned(),
            prefix: draft.prefix.trim().to_owned(),
            access_key_id,
            secret_access_key: draft.secret_access_key,
            force_path_style: draft.force_path_style,
            allow_insecure_local: draft.allow_insecure_local,
            updated_at: now,
            key_rotated_at: Some(now),
        }
        .checked()?;
        if let Some(saved) = saved {
            if (&saved.endpoint, &saved.bucket, &saved.prefix) == (&config.endpoint, &config.bucket, &config.prefix) {
                config.storage_id.clone_from(&saved.storage_id);
            }
            if (&saved.access_key_id, &saved.secret_access_key) == (&config.access_key_id, &config.secret_access_key) {
                config.key_rotated_at = Some(saved.keys_since());
            }
        }
        Ok(config)
    }

    pub fn switched(&self, enabled: bool, now: u64) -> Self {
        Self { enabled, updated_at: now, key_rotated_at: Some(self.keys_since()), ..self.clone() }
    }

    /// What may be shown of it. The secret is never part of that.
    pub fn shown(&self) -> StorageConfigView {
        let key = &self.access_key_id;
        StorageConfigView {
            storage_id: self.storage_id.clone(),
            enabled: self.enabled,
            provider: self.provider.clone(),
            endpoint: self.endpoint.clone(),
            region: self.region.clone(),
            bucket: self.bucket.clone(),
            prefix: self.prefix.clone(),
            access_key_id_mask: if key.len() > 8 { format!("{}••••{}", &key[..4], &key[key.len() - 4..]) } else { "已保存".into() },
            force_path_style: self.force_path_style,
            allow_insecure_local: self.allow_insecure_local,
            updated_at: self.updated_at,
            key_rotated_at: self.key_rotated_at,
        }
    }

    fn keys_since(&self) -> u64 {
        self.key_rotated_at.unwrap_or(self.updated_at)
    }

    fn checked(mut self) -> Result<Self, S3Error> {
        let url = check_endpoint(&self.endpoint, self.allow_insecure_local)?;
        self.endpoint = format!("{}{}", url.origin().ascii_serialization(), url.path().trim_end_matches('/'));
        self.prefix = normalize_s3_prefix(&self.prefix).map_err(|_| fail("invalid_config"))?;
        let key = |text: &str, max: usize| !text.is_empty() && text.len() <= max && is_printable(text);
        let time = |at: u64| at <= MAX_SAFE_INTEGER;
        let good = self.v == 1
            && is_user_s3_storage_id(&self.storage_id)
            && matches!(self.provider.as_str(), "aws" | "r2" | "minio" | "custom")
            && is_region(&self.region)
            && is_bucket(&self.bucket)
            && key(&self.access_key_id, 128)
            && key(&self.secret_access_key, 256)
            && time(self.updated_at)
            && self.key_rotated_at.is_none_or(time)
            && canonical_bytes(&self).is_ok_and(|bytes| bytes.len() <= MAX_VALUE_BYTES);
        if good { Ok(self) } else { Err(fail("invalid_config")) }
    }
}

fn is_printable(text: &str) -> bool {
    text.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn is_lower_alnum(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

fn is_region(text: &str) -> bool {
    text.len() <= 64 && text.bytes().next().is_some_and(is_lower_alnum) && text.bytes().all(|b| is_lower_alnum(b) || b == b'-')
}

fn is_bucket(text: &str) -> bool {
    (3..=63).contains(&text.len())
        && text.bytes().all(|b| is_lower_alnum(b) || matches!(b, b'.' | b'-'))
        && text.bytes().next().is_some_and(is_lower_alnum)
        && text.bytes().last().is_some_and(is_lower_alnum)
        && !text.contains("..")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reach {
    /// Hands out the credentials of a cloud machine, or is no address of a server at all.
    Forbidden,
    Local,
    Public,
}

fn reach_v4(ip: Ipv4Addr) -> Reach {
    let [a, b, c, d] = ip.octets();
    match (a, b) {
        (169, 254) | (0, _) | (198, 18 | 19) | (224.., _) => Reach::Forbidden,
        (100, 100) if (c, d) == (100, 200) => Reach::Forbidden,
        (192, 0) if (c, d) == (0, 192) => Reach::Forbidden,
        (127 | 10, _) | (172, 16..=31) | (192, 168) | (100, 64..=127) => Reach::Local,
        _ => Reach::Public,
    }
}

fn reach_v6(ip: Ipv6Addr) -> Reach {
    let embedded = |high: u16, low: u16| reach_v4(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low)));
    match ip.segments() {
        [0, 0, 0, 0, 0, 0, 0, 1] => Reach::Local,
        // Mapped, and translated by a NAT64 of the network.
        [0, 0, 0, 0, 0, 0xffff, high, low] | [0x64, 0xff9b, 0, 0, 0, 0, high, low] => embedded(high, low),
        // Other ways to carry an IPv4 address, which nothing serves files from.
        [0, 0, 0, 0, 0, 0, ..] | [0, 0, 0, 0, 0xffff, 0, ..] | [0, 0, 0, 0xffff, 0, 0, ..] => Reach::Forbidden,
        [0x64, 0xff9b, 1, ..] | [0x2002, ..] | [0x2001, 0, ..] => Reach::Forbidden,
        [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] => Reach::Forbidden,
        [first, ..] if first & 0xff80 == 0xfe80 || first & 0xff00 == 0xff00 => Reach::Forbidden,
        [first, ..] if first & 0xfe00 == 0xfc00 => Reach::Local,
        _ => Reach::Public,
    }
}

fn reach(host: &Host<&str>) -> Reach {
    let name = match host {
        Host::Ipv4(ip) => return reach_v4(*ip),
        Host::Ipv6(ip) => return reach_v6(*ip),
        Host::Domain(name) => name.trim_end_matches('.').to_ascii_lowercase(),
    };
    let labels: Vec<&str> = name.split('.').collect();
    if name.is_empty()
        || labels.contains(&"metadata")
        || labels.first() == Some(&"instance-data")
        || labels.last() == Some(&"instance-data")
        || name == "ec2.internal"
        || name.ends_with(".ec2.internal")
    {
        return Reach::Forbidden;
    }
    let local = [".localhost", ".local", ".lan", ".home.arpa", ".internal"];
    if labels.len() == 1 || local.iter().any(|end| name.ends_with(end)) { Reach::Local } else { Reach::Public }
}

fn allow(reach: Reach, https: bool, allow_local: bool) -> Result<(), S3Error> {
    match reach {
        Reach::Forbidden => Err(fail("metadata_blocked")),
        Reach::Public if !https => Err(fail("insecure_http")),
        Reach::Local if !https && !allow_local => Err(fail("insecure_http")),
        Reach::Local if !allow_local => Err(fail("private_address_blocked")),
        _ => Ok(()),
    }
}

fn decode(segment: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(segment.len());
    let mut rest = segment.bytes();
    while let Some(byte) = rest.next() {
        if byte == b'%' {
            let digits = [rest.next()?, rest.next()?];
            let hex = std::str::from_utf8(&digits).ok().filter(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))?;
            bytes.push(u8::from_str_radix(hex, 16).ok()?);
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes).ok()
}

/// The path as it was typed: parsing the address would already have resolved what is refused here.
fn has_unsafe_path(endpoint: &str) -> bool {
    let Some((_, rest)) = endpoint.split_once("://") else { return false };
    let path = rest.split_once('/').map_or("", |(_, path)| path);
    let path = path.split(['?', '#']).next().unwrap_or_default();
    path.split('/').any(|segment| decode(segment).is_none_or(|text| text == "." || text == ".." || text.contains(['/', '\\'])))
}

fn check_endpoint(endpoint: &str, allow_local: bool) -> Result<Url, S3Error> {
    let invalid = fail("invalid_endpoint");
    if endpoint.is_empty() || endpoint.len() > MAX_ENDPOINT_BYTES || !is_printable(endpoint) || endpoint.contains('\\') || has_unsafe_path(endpoint) {
        return Err(invalid);
    }
    let url = Url::parse(endpoint).map_err(|_| invalid)?;
    let clean = url.username().is_empty() && url.password().is_none() && url.query().is_none() && url.fragment().is_none();
    if !matches!(url.scheme(), "https" | "http") || !clean {
        return Err(invalid);
    }
    allow(reach(&url.host().ok_or(invalid)?), url.scheme() == "https", allow_local)?;
    Ok(url)
}

/// RFC 3986, as the signature wants it.
fn encode(segment: &str) -> String {
    segment.bytes().fold(String::with_capacity(segment.len()), |mut out, b| {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
        out
    })
}

fn object_url(config: &UserS3Config, key: &str) -> Result<Url, S3Error> {
    let invalid = |_| fail("invalid_endpoint");
    let base = check_endpoint(&config.endpoint, config.allow_insecure_local)?;
    let mut path = String::new();
    for segment in base.path().split('/').filter(|segment| !segment.is_empty()) {
        path = format!("{path}/{}", encode(&decode(segment).ok_or(fail("invalid_endpoint"))?));
    }
    let key = key.split('/').map(encode).collect::<Vec<_>>().join("/");
    let mut url = base.clone();
    if config.force_path_style {
        url.set_path(&format!("{path}/{}/{key}", config.bucket));
        return Ok(url);
    }
    let Some(Host::Domain(host)) = base.host() else { return Err(fail("path_style_required")) };
    url.set_host(Some(&format!("{}.{host}", config.bucket))).map_err(invalid)?;
    url.set_path(&format!("{path}/{key}"));
    check_endpoint(&url.origin().ascii_serialization(), config.allow_insecure_local)?;
    Ok(url)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

/// AWS Signature Version 4. The path of `url` is already encoded the way it is signed.
fn sign(method: &Method, url: &Url, config: &UserS3Config, body: &[u8], at: DateTime<Utc>) -> [(&'static str, String); 3] {
    let (day, time) = (at.format("%Y%m%d").to_string(), at.format("%Y%m%dT%H%M%SZ").to_string());
    let payload = hex(&sha256(body));
    let host = match (url.host_str().unwrap_or_default(), url.port()) {
        (host, Some(port)) => format!("{host}:{port}"),
        (host, None) => host.to_owned(),
    };
    let names = "host;x-amz-content-sha256;x-amz-date";
    let request = format!("{method}\n{}\n\nhost:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{time}\n\n{names}\n{payload}", url.path());
    let scope = format!("{day}/{}/s3/aws4_request", config.region);
    let text = format!("AWS4-HMAC-SHA256\n{time}\n{scope}\n{}", hex(&sha256(request.as_bytes())));
    let mut key = hmac_sha256(format!("AWS4{}", config.secret_access_key).as_bytes(), day.as_bytes());
    for part in [config.region.as_str(), "s3", "aws4_request"] {
        key = hmac_sha256(&key, part.as_bytes());
    }
    let signature = hex(&hmac_sha256(&key, text.as_bytes()));
    let credential = format!("{}/{scope}", config.access_key_id);
    [
        ("x-amz-date", time),
        ("x-amz-content-sha256", payload),
        ("authorization", format!("AWS4-HMAC-SHA256 Credential={credential}, SignedHeaders={names}, Signature={signature}")),
    ]
}

/// Where `url` leads now. The request goes to exactly these addresses, so a name cannot change in between.
async fn addresses(url: &Url, allow_local: bool) -> Result<Option<(String, Vec<SocketAddr>)>, S3Error> {
    let Some(Host::Domain(host)) = url.host() else { return Ok(None) };
    let https = url.scheme() == "https";
    let port = url.port_or_known_default().unwrap_or(443);
    let found: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await.map_err(|_| passing("network_error"))?.collect();
    if found.is_empty() {
        return Err(passing("network_error"));
    }
    for address in &found {
        let kind = match address.ip() {
            // A proxy on this computer answers for every name with an address from this range, and TLS still proves the server.
            IpAddr::V4(ip) if https && matches!(ip.octets(), [198, 18 | 19, ..]) => Reach::Public,
            IpAddr::V4(ip) => reach_v4(ip),
            IpAddr::V6(ip) => reach_v6(ip),
        };
        allow(kind, https, allow_local)?;
    }
    Ok(Some((host.to_owned(), found)))
}

fn transport(error: &reqwest::Error) -> S3Error {
    if error.is_timeout() {
        return passing("timeout");
    }
    let mut source: Option<&dyn std::error::Error> = Some(error);
    while let Some(cause) = source {
        let text = cause.to_string().to_ascii_lowercase();
        if text.contains("certificate") || text.contains("tls") {
            return fail("tls_error");
        }
        source = cause.source();
    }
    passing("network_error")
}

async fn read_up_to(response: &mut Response, limit: usize) -> Result<Vec<u8>, S3Error> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| transport(&error))? {
        bytes.extend_from_slice(&chunk[..chunk.len().min(limit - bytes.len())]);
        if bytes.len() == limit {
            break;
        }
    }
    Ok(bytes)
}

fn tag<'a>(xml: &'a str, name: &str) -> &'a str {
    let after = xml.split_once(&format!("<{name}>")).map_or("", |(_, after)| after);
    after.split_once(&format!("</{name}>")).map_or("", |(text, _)| text.trim())
}

fn refusal(status: u16, has_region: bool, xml: &str, method: &Method) -> S3Error {
    if (300..400).contains(&status) {
        return fail(if has_region { "wrong_region" } else { "redirect_blocked" });
    }
    let message = tag(xml, "Message").to_ascii_lowercase();
    match tag(xml, "Code") {
        "SignatureDoesNotMatch" | "InvalidAccessKeyId" | "InvalidToken" => return fail("signature_error"),
        "RequestTimeTooSkewed" => return fail("clock_skew"),
        "AuthorizationHeaderMalformed" | "AuthorizationQueryParametersError" | "IllegalLocationConstraintException" | "InvalidRegion" => {
            return fail("wrong_region");
        }
        "PermanentRedirect" if message.contains("region") => return fail("wrong_region"),
        _ if message.contains("expecting ") => return fail("wrong_region"),
        "PermanentRedirect" => return fail("path_style_required"),
        _ if ["path-style", "path style", "addressing"].iter().any(|word| message.contains(word)) => return fail("path_style_required"),
        "NoSuchBucket" => return fail("bucket_not_found"),
        "NoSuchKey" => return fail("object_not_found"),
        "AccessDenied" => return fail("access_denied"),
        _ => {}
    }
    match status {
        403 => fail("access_denied"),
        404 if method == Method::GET => fail("object_not_found"),
        404 => fail("bucket_not_found"),
        400 => fail("path_style_required"),
        429 | 500.. => passing("server_error"),
        _ => fail("server_error"),
    }
}

/// One request. `limit` is how long an answer that says yes may be.
async fn request(config: &UserS3Config, method: Method, key: &str, body: &[u8], limit: usize, timeout: Duration) -> Result<Vec<u8>, S3Error> {
    let url = object_url(config, key)?;
    let mut client = Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(timeout).user_agent("BosunDesktop/0.1");
    if let Some((host, found)) = addresses(&url, config.allow_insecure_local).await? {
        client = client.resolve_to_addrs(&host, &found);
    }
    if url.host().is_some_and(|host| reach(&host) == Reach::Local) {
        client = client.no_proxy();
    }
    let mut request = client.build().map_err(|_| fail("network_error"))?.request(method.clone(), url.clone());
    for (name, value) in sign(&method, &url, config, body, Utc::now()) {
        request = request.header(name, value);
    }
    if method == Method::PUT {
        request = request.header("content-type", "application/octet-stream").body(body.to_vec());
    }
    let mut response = request.send().await.map_err(|error| transport(&error))?;
    let status = response.status();
    if !status.is_success() {
        let has_region = response.headers().contains_key("x-amz-bucket-region");
        let xml = read_up_to(&mut response, MAX_ERROR_BODY_BYTES).await.unwrap_or_default();
        return Err(refusal(status.as_u16(), has_region, &String::from_utf8_lossy(&xml), &method));
    }
    // One byte more than expected tells that the object is another one.
    if method == Method::GET { read_up_to(&mut response, limit + 1).await } else { Ok(Vec::new()) }
}

async fn request_again(config: &UserS3Config, method: Method, key: &str, body: &[u8], limit: usize) -> Result<Vec<u8>, S3Error> {
    let mut attempt = 0;
    loop {
        match request(config, method.clone(), key, body, limit, TRANSFER_TIMEOUT).await {
            Err(error) if error.retryable && attempt < RETRIES => {
                tokio::time::sleep(RETRY_BASE * 2_u32.pow(attempt)).await;
                attempt += 1;
            }
            result => return result,
        }
    }
}

fn key_of(config: &UserS3Config, reference: &BlobReference) -> Result<String, S3Error> {
    s3_object_key(&config.prefix, &reference.file_key, &reference.blob).map_err(|_| fail("integrity_failed"))
}

/// Encrypts `plaintext` and puts it into the bucket.
pub async fn upload(config: &UserS3Config, plaintext: &[u8]) -> Result<BlobReference, S3Error> {
    let (mut reference, ciphertext) = seal_blob(plaintext).map_err(|_| fail("size_exceeded"))?;
    request_again(config, Method::PUT, &key_of(config, &reference)?, &ciphertext, 0).await?;
    reference.storage_id = Some(config.storage_id.clone());
    Ok(reference)
}

/// Fetches an object and opens it. Nothing comes back unless it is exactly the one that `reference` names.
pub async fn download(config: &UserS3Config, reference: &BlobReference) -> Result<Vec<u8>, S3Error> {
    let size = blob_ciphertext_bytes(reference.size).map_err(|_| fail("size_exceeded"))?;
    let ciphertext = request_again(config, Method::GET, &key_of(config, reference)?, &[], size).await?;
    open_blob(reference, &ciphertext, false).map_err(|_| fail("integrity_failed"))
}

/// The steps of a test, in their order.
pub const TEST_STEPS: [&str; 3] = ["put", "get", "delete"];

/// Writes, reads and deletes a small object. An error comes with the index of its step in `TEST_STEPS`.
pub async fn test(config: &UserS3Config) -> Result<(), (usize, S3Error)> {
    let probe = format!("bosun-s3-probe:{}", uuid::Uuid::new_v4());
    let (reference, ciphertext) = seal_blob(probe.as_bytes()).map_err(|_| (0, fail("invalid_config")))?;
    let key = key_of(config, &reference).map_err(|error| (0, error))?;
    request(config, Method::PUT, &key, &ciphertext, 0, TEST_TIMEOUT).await.map_err(|error| (0, error))?;
    let read = async {
        let bytes = request(config, Method::GET, &key, &[], ciphertext.len(), TEST_TIMEOUT).await?;
        open_blob(&reference, &bytes, false).map_err(|_| fail("integrity_failed"))
    }
    .await;
    let deleted = request(config, Method::DELETE, &key, &[], 0, TEST_TIMEOUT).await;
    read.map_err(|error| (1, error))?;
    match deleted {
        Err(error) if error.code != "object_not_found" => Err((2, error)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use serde_json::json;

    fn draft(endpoint: &str, allow_insecure_local: bool) -> S3Draft {
        S3Draft {
            provider: "aws".into(),
            endpoint: endpoint.into(),
            region: "us-east-1".into(),
            bucket: "my-bucket".into(),
            prefix: "bosun".into(),
            access_key_id: "AKIAIOSFODNN7EXAMPLE".into(),
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".into(),
            force_path_style: true,
            allow_insecure_local,
        }
    }

    fn config(endpoint: &str) -> UserS3Config {
        UserS3Config::from_draft(draft(endpoint, true), None, false, 5).unwrap()
    }

    /// The same vector as in `crates/bosund/src/s3_storage.rs`, which was made by the TypeScript client.
    #[test]
    fn a_request_is_signed_like_everywhere_else() {
        let url = Url::parse("https://s3.us-east-1.amazonaws.com/my-bucket/bosun/obj").unwrap();
        let at = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
        let [date, payload, authorization] = sign(&Method::PUT, &url, &config("https://s3.us-east-1.amazonaws.com"), b"hello-bosun-s3", at);
        assert_eq!(date.1, "20260101T000000Z");
        assert_eq!(payload.1, "8e1aec008cb59480c2451686f235abcef9b2790b0d47f342bef63300ce2a1f92");
        assert!(authorization.1.ends_with("Signature=29e3c63bbdfd5a8b7c1a5a2ad1f16dab6121a30c81c2bb3f081e313c82629403"), "{}", authorization.1);
    }

    #[test]
    fn an_endpoint_is_public_and_encrypted_unless_the_person_allows_more() {
        let check = |endpoint: &str, local| check_endpoint(endpoint, local).map(|_| ()).map_err(|error| error.code);
        for good in ["https://s3.eu-west-1.amazonaws.com", "https://files.example.com:9000/s3/"] {
            assert_eq!(check(good, false), Ok(()), "{good}");
        }
        for local in ["http://localhost:9000", "http://192.168.1.5:9000", "http://nas.lan", "http://[::1]:9000", "http://[fd12::1]", "http://100.64.0.1"] {
            assert_eq!(check(local, true), Ok(()), "{local}");
            assert_eq!(check(local, false), Err("insecure_http"), "{local}");
        }
        assert_eq!(check("https://10.0.0.1", false), Err("private_address_blocked"));
        assert_eq!(check("http://s3.example.com", true), Err("insecure_http"));
        for forbidden in [
            "http://169.254.169.254", "https://2852039166", "https://100.100.100.200", "https://metadata.google.internal", "https://[fe80::1]",
            "https://[::ffff:169.254.169.254]", "https://[fd00:ec2::254]", "https://0.0.0.0", "https://[::]",
        ] {
            assert_eq!(check(forbidden, true), Err("metadata_blocked"), "{forbidden}");
        }
        for bad in ["", "s3.example.com", "ftp://a.example", "https://me:pw@a.example", "https://a.example/?q", "https://a.example/#f", "https://a.example/x/../y",
            "https://a.example/%2e%2e/y", "https://a.example/a%2Fb", "https://a.example\\b", "https://a.example/ b"] {
            assert_eq!(check(bad, true), Err("invalid_endpoint"), "{bad}");
        }
    }

    #[test]
    fn a_change_keeps_the_id_of_a_bucket_that_stays() {
        let first = config("https://s3.example.com/");
        assert_eq!((first.endpoint.as_str(), first.enabled, first.key_rotated_at), ("https://s3.example.com", true, Some(5)));
        let paused = first.switched(false, 6);
        assert_eq!((paused.enabled, paused.updated_at, paused.key_rotated_at), (false, 6, Some(5)));

        let change = |change: &dyn Fn(&mut S3Draft), rotate_only| {
            let mut draft = draft("https://s3.example.com", true);
            change(&mut draft);
            UserS3Config::from_draft(draft, Some(&paused), rotate_only, 9)
        };
        let region = change(&|draft| draft.region = "eu-west-1".into(), false).unwrap();
        assert_eq!((&region.storage_id, region.enabled, region.key_rotated_at), (&first.storage_id, false, Some(5)));
        let moved = change(&|draft| draft.bucket = "another".into(), false).unwrap();
        assert_ne!(moved.storage_id, first.storage_id);
        let rotated = change(&|draft| (draft.bucket, draft.secret_access_key) = ("ignored".into(), "new".into()), true).unwrap();
        assert_eq!((rotated.bucket.as_str(), &rotated.storage_id, rotated.key_rotated_at), ("my-bucket", &first.storage_id, Some(9)));
        for bad in ["", "Upper", "a..b", "-ab", "ab"] {
            assert_eq!(change(&|draft| draft.bucket = bad.into(), false), Err(S3Error::INVALID_CONFIG), "{bad}");
        }
        assert_eq!(UserS3Config::from_draft(draft("https://s3.example.com", false), None, true, 9), Err(S3Error::INVALID_CONFIG));
    }

    #[test]
    fn a_saved_setting_is_read_strictly_enough() {
        let config = config("https://s3.example.com");
        let mut value = json!(config);
        value["later"] = json!("a field of a newer client");
        assert_eq!(UserS3Config::read(&value), Ok(config));
        value["v"] = json!(2);
        assert_eq!(UserS3Config::read(&value), Err(S3Error::INVALID_CONFIG));
        assert!(!format!("{:?} {:?}", UserS3Config::read(&value), draft("https://a.example", false)).contains("AKIA"));
    }

    #[test]
    fn an_object_has_its_address_in_both_styles() {
        let mut config = config("https://s3.example.com/base");
        let url = |config: &UserS3Config| object_url(config, "bosun/a b").map(|url| url.to_string());
        assert_eq!(url(&config).unwrap(), "https://s3.example.com/base/my-bucket/bosun/a%20b");
        config.force_path_style = false;
        assert_eq!(url(&config).unwrap(), "https://my-bucket.s3.example.com/base/bosun/a%20b");
        config.endpoint = "https://1.1.1.1".into();
        assert_eq!(url(&config).unwrap_err().code, "path_style_required");
    }

    #[test]
    fn a_refusal_says_what_to_check() {
        let code = |status, code: &str, message: &str| {
            refusal(status, false, &format!("<Error><Code>{code}</Code><Message>{message}</Message></Error>"), &Method::PUT)
        };
        assert_eq!(code(403, "SignatureDoesNotMatch", ""), fail("signature_error"));
        assert_eq!(code(403, "RequestTimeTooSkewed", ""), fail("clock_skew"));
        assert_eq!(code(400, "Other", "expecting 'eu-west-1'"), fail("wrong_region"));
        assert_eq!(code(404, "NoSuchBucket", ""), fail("bucket_not_found"));
        assert_eq!(code(503, "SlowDown", ""), passing("server_error"));
        assert_eq!(refusal(301, true, "", &Method::GET), fail("wrong_region"));
        assert_eq!(refusal(404, false, "", &Method::GET), fail("object_not_found"));
    }
}
