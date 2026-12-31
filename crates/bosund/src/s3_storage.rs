//! Wire-compatible encrypted blob storage backends for `bosund`:
//!
//! - User-managed S3 storage (`UserS3StorageConfig`, SSRF validation, AWS SigV4,
//!   `DaemonUserS3Storage` with `0600` cache persistence, `UserS3Client`)
//! - Server-managed S3 via Better Upload HTTP API (`create_device_http_auth_header`,
//!   `BetterUploadClient`, `execute_better_upload_ticket`)
//! - Unified `DaemonBlobBackend` routing across User S3 -> Better Upload -> local encrypted store.
//!
//! Wire compatibility targets:
//! - `packages/crypto/src/blob.ts`
//! - `packages/crypto/src/s3-config.ts`
//! - `packages/crypto/src/s3-client.ts`
//! - `packages/crypto/src/better-upload-client.ts`
//! - `apps/bosund/src/s3-storage.ts`

use std::collections::HashMap;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::Ipv6Addr;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Command;
use tokio::sync::Semaphore;

use crate::crypto::{
    b64u, base32_encode, canonical_bytes, canonicalize, ed25519_sign, from_b64u, from_b64u_fixed,
    hmac_sha256, is_account_id, is_device_id, random_bytes, sha256_parts,
};
use crate::identity_ext::{is_blob_id, MAX_SAFE_INTEGER};
use crate::local_relay::{BlobReservation, LocalEncryptedBlobStore};
use crate::thread_ops::{
    blob_ciphertext_bytes, decrypt_blob_reference, open_blob, seal_blob, BlobReference,
    MAX_BLOB_PLAINTEXT_BYTES,
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

pub const MAX_STORAGE_ID_LENGTH: usize = 64;
pub const MAX_S3_PREFIX_BYTES: usize = 256;
pub const USER_S3_MAX_ENDPOINT_CHARS: usize = 512;
pub const USER_S3_MAX_REGION_CHARS: usize = 64;
pub const USER_S3_MIN_BUCKET_CHARS: usize = 3;
pub const USER_S3_MAX_BUCKET_CHARS: usize = 63;
pub const USER_S3_MAX_ACCESS_KEY_CHARS: usize = 128;
pub const USER_S3_MAX_SECRET_KEY_CHARS: usize = 256;
pub const USER_S3_MAX_VALUE_BYTES: usize = 16 * 1024;

pub const BETTER_UPLOAD_PATH: &str = "/v0/upload";
pub const BETTER_UPLOAD_COMMIT_PATH: &str = "/v0/upload/commit";
pub const BETTER_UPLOAD_DOWNLOAD_PATH: &str = "/v0/upload/download";
pub const BETTER_UPLOAD_ROUTE: &str = "blobs";
pub const BETTER_UPLOAD_ATTACHMENTS_ROUTE: &str = "attachments";
pub const BETTER_UPLOAD_CONTENT_TYPE: &str = "application/octet-stream";

const S3_DIR_DOMAIN: &[u8] = b"bosun/s3-object-dir/v0\0";
const EMPTY_PAYLOAD_SHA256_HEX: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const DEVICE_AUTH_PREFIX: &str = "Bosun-Device ";
const MAX_DEVICE_AUTH_HEADER_LEN: usize = 1024;
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
const MAX_CONTROL_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const DEFAULT_MAX_CONCURRENCY: usize = 3;
const DEFAULT_MAX_RETRIES: usize = 2;
const DEFAULT_RETRY_BASE_MS: u64 = 250;
const DEFAULT_BACKEND_TIMEOUT: Duration = Duration::from_secs(120);
/// A part of a snapshot has up to 64 MiB.
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(600);
const S3_CACHE_FILENAME: &str = "s3-storage.json";

const KNOWN_S3_CONFIG_FIELDS: &[&str] = &[
    "v",
    "storageId",
    "enabled",
    "provider",
    "endpoint",
    "region",
    "bucket",
    "prefix",
    "accessKeyId",
    "secretAccessKey",
    "forcePathStyle",
    "allowInsecureLocal",
    "updatedAt",
    "keyRotatedAt",
];

const METADATA_HOSTS: &[&str] = &[
    "metadata",
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
    "metadata.azure.com",
    "metadata.aws.internal",
    "metadata.tencentyun.com",
    "metadata.aliyun.internal",
];

const SAFE_PRESIGNED_PUT_HEADERS: &[&str] = &[
    "x-amz-acl",
    "x-amz-storage-class",
    "x-amz-tagging",
    "cache-control",
];

// ---------------------------------------------------------------------------
// Error Type
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum S3StorageError {
    #[error("invalid S3 config: {0}")]
    InvalidConfig(String),
    #[error("invalid endpoint: {0}")]
    InvalidEndpoint(String),
    #[error("insecure HTTP blocked: {0}")]
    InsecureHttp(String),
    #[error("private or loopback address blocked: {0}")]
    PrivateAddressBlocked(String),
    #[error("metadata or link-local address blocked: {0}")]
    MetadataBlocked(String),
    #[error("redirect blocked: {0}")]
    RedirectBlocked(String),
    #[error("path-style addressing required: {0}")]
    PathStyleRequired(String),
    #[error("signature error: {0}")]
    SignatureError(String),
    #[error("access denied: {0}")]
    AccessDenied(String),
    #[error("bucket not found: {0}")]
    BucketNotFound(String),
    #[error("blob not found")]
    NotFound,
    #[error("wrong region: {0}")]
    WrongRegion(String),
    #[error("clock skew: {0}")]
    ClockSkew(String),
    #[error("TLS error: {0}")]
    TlsError(String),
    #[error("request timed out: {0}")]
    Timeout(String),
    #[error("network error: {0}")]
    NetworkError(String),
    #[error("size exceeded: {0}")]
    SizeExceeded(String),
    #[error("integrity verification failed: {0}")]
    IntegrityFailed(String),
    #[error("quota exceeded")]
    Quota,
    #[error("storage unavailable: {0}")]
    StorageUnavailable(String),
    #[error("server error (HTTP {status}): {message}")]
    ServerError {
        status: u16,
        message: String,
        retryable: bool,
    },
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl S3StorageError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidConfig(_) => "invalid_config",
            Self::InvalidEndpoint(_) => "invalid_endpoint",
            Self::InsecureHttp(_) => "insecure_http",
            Self::PrivateAddressBlocked(_) => "private_address_blocked",
            Self::MetadataBlocked(_) => "metadata_blocked",
            Self::RedirectBlocked(_) => "redirect_blocked",
            Self::PathStyleRequired(_) => "path_style_required",
            Self::SignatureError(_) => "signature_error",
            Self::AccessDenied(_) => "access_denied",
            Self::BucketNotFound(_) => "bucket_not_found",
            Self::NotFound => "object_not_found",
            Self::WrongRegion(_) => "wrong_region",
            Self::ClockSkew(_) => "clock_skew",
            Self::TlsError(_) => "tls_error",
            Self::Timeout(_) => "timeout",
            Self::NetworkError(_) => "network_error",
            Self::SizeExceeded(_) => "size_exceeded",
            Self::IntegrityFailed(_) => "integrity_failed",
            Self::Quota => "quota",
            Self::StorageUnavailable(_) => "storage_unavailable",
            Self::ServerError { .. } => "server_error",
            Self::Io(_) => "io_error",
        }
    }

    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Timeout(_) | Self::NetworkError(_) => true,
            Self::ServerError { retryable, .. } => *retryable,
            _ => false,
        }
    }
}

// ---------------------------------------------------------------------------
// Config Schema
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum S3Provider {
    Aws,
    R2,
    Minio,
    Custom,
}

/// Account-synced encrypted user S3 storage configuration (§6.1 `settings.storage.s3`, v1).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserS3StorageConfig {
    pub v: u8,
    pub storage_id: String,
    pub enabled: bool,
    pub provider: S3Provider,
    pub endpoint: String,
    pub region: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub force_path_style: bool,
    pub allow_insecure_local: bool,
    pub updated_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_rotated_at: Option<u64>,
}

impl fmt::Debug for UserS3StorageConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UserS3StorageConfig")
            .field("v", &self.v)
            .field("storage_id", &self.storage_id)
            .field("enabled", &self.enabled)
            .field("provider", &self.provider)
            .field("endpoint", &self.endpoint)
            .field("region", &self.region)
            .field("bucket", &self.bucket)
            .field("prefix", &self.prefix)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field("force_path_style", &self.force_path_style)
            .field("allow_insecure_local", &self.allow_insecure_local)
            .field("updated_at", &self.updated_at)
            .field("key_rotated_at", &self.key_rotated_at)
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Storage ID, Prefix & Deterministic S3 Object Key (§3.6.1)
// ---------------------------------------------------------------------------

/// Valid wire `storageId` syntax inside an encrypted `BlobReference` (§3.6).
pub fn is_storage_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_STORAGE_ID_LENGTH
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// Canonical v0 user-managed S3 storageId (`^stg_[a-z2-7]{26}$`).
pub fn is_user_s3_storage_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("stg_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

/// Generates a random canonical v0 user-managed S3 `storageId`.
pub fn generate_storage_id() -> String {
    let bytes = random_bytes::<17>();
    format!("stg_{}", &base32_encode(&bytes)[..26])
}

/// Validates and normalizes an optional S3 key prefix into `""` or `"<prefix>/"`.
pub fn normalize_s3_prefix(raw: &str) -> Result<String, S3StorageError> {
    if raw.len() > MAX_S3_PREFIX_BYTES {
        return Err(S3StorageError::InvalidConfig(
            "S3 prefix exceeds 256 bytes".into(),
        ));
    }
    if raw.is_empty() {
        return Ok(String::new());
    }
    if raw
        .bytes()
        .any(|b| b <= 0x1f || b == 0x7f || b == b'\\')
    {
        return Err(S3StorageError::InvalidConfig(
            "S3 prefix contains forbidden characters".into(),
        ));
    }
    if raw.starts_with('/') {
        return Err(S3StorageError::InvalidConfig(
            "S3 prefix must not start with /".into(),
        ));
    }
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(S3StorageError::InvalidConfig(
            "S3 prefix must not be only slashes".into(),
        ));
    }
    if trimmed.contains("//") {
        return Err(S3StorageError::InvalidConfig(
            "S3 prefix must not contain empty path segments".into(),
        ));
    }
    if trimmed.split('/').any(|seg| seg == "." || seg == "..") {
        return Err(S3StorageError::InvalidConfig(
            "S3 prefix must not contain dot segments".into(),
        ));
    }
    let normalized = format!("{trimmed}/");
    if normalized.len() > MAX_S3_PREFIX_BYTES {
        return Err(S3StorageError::InvalidConfig(
            "normalized S3 prefix exceeds 256 bytes".into(),
        ));
    }
    Ok(normalized)
}

pub fn is_valid_s3_prefix(value: &str) -> bool {
    normalize_s3_prefix(value).is_ok()
}

/// Derives the 16-char (80-bit) account-unrelated directory from `file_key` (§3.6.1):
/// `base32_lower(SHA-256("bosun/s3-object-dir/v0\0" || decoded_32B_file_key))[..16]`.
pub fn s3_object_dir(file_key: &str) -> Result<String, S3StorageError> {
    if !is_blob_id(file_key) {
        return Err(S3StorageError::InvalidConfig("invalid fileKey".into()));
    }
    let key_bytes = from_b64u_fixed::<32>(file_key)
        .map_err(|_| S3StorageError::InvalidConfig("invalid fileKey".into()))?;
    let digest = sha256_parts(&[S3_DIR_DOMAIN, &key_bytes]);
    Ok(base32_encode(&digest)[..16].to_owned())
}

/// Deterministic S3 object key: `<normalizedPrefix><dir>/<blobId>` (NO `.enc` suffix).
pub fn s3_object_key(prefix: &str, file_key: &str, blob: &str) -> Result<String, S3StorageError> {
    if !is_blob_id(blob) {
        return Err(S3StorageError::InvalidConfig("invalid blob id".into()));
    }
    let norm_prefix = normalize_s3_prefix(prefix)?;
    let dir = s3_object_dir(file_key)?;
    Ok(format!("{norm_prefix}{dir}/{blob}"))
}

// ---------------------------------------------------------------------------
// URL Parsing, IP/Host Classification & SSRF Protection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostClass {
    Metadata,
    Local,
    Public,
}

/// Parsed HTTP/HTTPS URL with canonicalized scheme, host, optional non-default port, path, and query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHttpUrl {
    pub scheme: String,
    pub hostname: String,
    pub port: Option<u16>,
    pub path: String,
    pub query: Option<String>,
}

impl ParsedHttpUrl {
    pub fn default_port(&self) -> u16 {
        if self.scheme == "https" {
            443
        } else {
            80
        }
    }

    pub fn effective_port(&self) -> u16 {
        self.port.unwrap_or_else(|| self.default_port())
    }

    /// Matches WHATWG `URL.host` (omits default port 80/443).
    pub fn host_header(&self) -> String {
        match self.port {
            Some(p) => format!("{}:{p}", self.hostname),
            None => self.hostname.clone(),
        }
    }

    /// Matches WHATWG `URL.origin`.
    pub fn origin(&self) -> String {
        format!("{}://{}", self.scheme, self.host_header())
    }

    /// Bare hostname without IPv6 brackets (`[::1]` -> `::1`).
    pub fn bare_host(&self) -> &str {
        self.hostname
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(&self.hostname)
    }

    pub fn request_target(&self) -> String {
        match &self.query {
            Some(q) => format!("{}?{q}", self.path),
            None => self.path.clone(),
        }
    }

    pub fn connect_addr(&self) -> String {
        format!("{}:{}", self.hostname, self.effective_port())
    }

    pub fn to_url_string(&self) -> String {
        match &self.query {
            Some(q) => format!("{}{}?{q}", self.origin(), self.path),
            None => format!("{}{}", self.origin(), self.path),
        }
    }
}

impl fmt::Display for ParsedHttpUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_url_string())
    }
}

fn is_printable_no_space(s: &str) -> bool {
    s.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn parse_ipv4_dotted_quad(host: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u8; 4];
    for (idx, part) in parts.iter().enumerate() {
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let n: u16 = part.parse().ok()?;
        if n > 255 {
            return None;
        }
        out[idx] = n as u8;
    }
    Some(out)
}

fn parse_whatwg_ipv4_number(part: &str) -> Option<u64> {
    if part.is_empty() {
        return None;
    }
    if let Some(hex) = part
        .strip_prefix("0x")
        .or_else(|| part.strip_prefix("0X"))
    {
        if hex.is_empty() {
            return Some(0);
        }
        if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        return u64::from_str_radix(hex, 16).ok();
    }
    if part.len() > 1 && part.starts_with('0') {
        if !part.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
            return None;
        }
        return u64::from_str_radix(&part[1..], 8).ok();
    }
    if !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

/// WHATWG URL host IPv4 parser (handles decimal/hex/octal single-integer and shorthand forms
/// such as `0xa9fea9fe`, `2852039166`, `127.1`, `0177.0.0.1`).
///
/// Returns `Ok(Some([a, b, c, d]))` for an IPv4 host, `Ok(None)` for a non-IPv4 domain name,
/// and `Err(())` if the host ends in a numeric label that is an invalid IPv4 address.
fn parse_whatwg_ipv4(host: &str) -> Result<Option<[u8; 4]>, ()> {
    let mut parts: Vec<&str> = host.split('.').collect();
    if parts.last() == Some(&"") {
        if parts.len() == 1 {
            return Ok(None);
        }
        parts.pop();
    }
    let last = *parts.last().ok_or(())?;
    let ends_in_number = if last.is_empty() {
        false
    } else if last.bytes().all(|b| b.is_ascii_digit()) {
        true
    } else if let Some(hex) = last
        .strip_prefix("0x")
        .or_else(|| last.strip_prefix("0X"))
    {
        hex.bytes().all(|b| b.is_ascii_hexdigit())
    } else {
        false
    };
    if !ends_in_number {
        return Ok(None);
    }
    if parts.len() > 4 {
        return Err(());
    }
    let mut numbers = Vec::with_capacity(parts.len());
    for part in &parts {
        let Some(n) = parse_whatwg_ipv4_number(part) else {
            return Err(());
        };
        numbers.push(n);
    }
    for &n in &numbers[..numbers.len() - 1] {
        if n > 255 {
            return Err(());
        }
    }
    let last_limit = 1u64 << (8 * (5 - numbers.len()));
    let last_val = *numbers.last().unwrap();
    if last_val >= last_limit {
        return Err(());
    }
    let mut ipv4 = last_val;
    for (idx, &n) in numbers[..numbers.len() - 1].iter().enumerate() {
        ipv4 += n << (8 * (3 - idx));
    }
    if ipv4 > u32::MAX as u64 {
        return Err(());
    }
    Ok(Some((ipv4 as u32).to_be_bytes()))
}

fn parse_ipv6_inner(raw_inner: &str) -> Option<[u16; 8]> {
    let inner = raw_inner.to_ascii_lowercase();
    if inner.is_empty() || inner.contains('%') {
        return None;
    }

    let mut head = inner.as_str();
    let mut embedded_ipv4: Option<[u8; 4]> = None;
    if let Some(last_colon) = inner.rfind(':') {
        let tail = &inner[last_colon + 1..];
        if tail.contains('.') {
            embedded_ipv4 = Some(parse_ipv4_dotted_quad(tail)?);
            head = &inner[..last_colon];
        }
    }

    let target_groups = if embedded_ipv4.is_some() { 6 } else { 8 };
    let halves: Vec<&str> = head.split("::").collect();
    if halves.len() > 2 {
        return None;
    }

    let parse_groups = |part: &str| -> Option<Vec<u16>> {
        if part.is_empty() {
            return Some(Vec::new());
        }
        let mut nums = Vec::new();
        for g in part.split(':') {
            if g.is_empty() || g.len() > 4 || !g.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            nums.push(u16::from_str_radix(g, 16).ok()?);
        }
        Some(nums)
    };

    let left = parse_groups(halves[0])?;
    let right = if halves.len() == 2 {
        parse_groups(halves[1])?
    } else {
        Vec::new()
    };

    let sum = left.len() + right.len();
    if sum > target_groups {
        return None;
    }
    let missing = target_groups - sum;
    if (halves.len() == 1 && missing != 0) || (halves.len() == 2 && missing < 1) {
        return None;
    }

    let mut hextets = Vec::with_capacity(8);
    hextets.extend_from_slice(&left);
    hextets.resize(hextets.len() + missing, 0);
    hextets.extend_from_slice(&right);
    if let Some(v4) = embedded_ipv4 {
        hextets.push((u16::from(v4[0]) << 8) | u16::from(v4[1]));
        hextets.push((u16::from(v4[2]) << 8) | u16::from(v4[3]));
    }
    hextets.try_into().ok()
}

fn parse_ipv6_bracketed(raw_host: &str) -> Option<[u16; 8]> {
    let inner = raw_host.strip_prefix('[')?.strip_suffix(']')?;
    parse_ipv6_inner(inner)
}

fn is_metadata_ipv4([a, b, c, d]: [u8; 4]) -> bool {
    if a == 169 && b == 254 {
        return true; // Link-local / AWS, GCP, Azure, ECS metadata
    }
    if a == 100 && b == 100 && c == 100 && d == 200 {
        return true; // Alibaba Cloud metadata
    }
    if a == 192 && b == 0 && c == 0 && d == 192 {
        return true; // Oracle Cloud metadata
    }
    if a == 0 {
        return true; // 0.0.0.0/8 unspecified
    }
    if a == 198 && (b == 18 || b == 19) {
        return true; // 198.18.0.0/15 benchmarking
    }
    if a >= 224 {
        return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
    }
    false
}

fn is_private_or_loopback_ipv4([a, b, _, _]: [u8; 4]) -> bool {
    if a == 127 || a == 10 {
        return true;
    }
    if a == 172 && (16..=31).contains(&b) {
        return true;
    }
    if a == 192 && b == 168 {
        return true;
    }
    if a == 100 && (64..=127).contains(&b) {
        return true; // CGNAT
    }
    false
}

fn classify_ipv6(h: [u16; 8]) -> HostClass {
    // Loopback ::1 (checked before ::/96)
    if h == [0, 0, 0, 0, 0, 0, 0, 1] {
        return HostClass::Local;
    }
    // Unspecified :: and deprecated IPv4-compatible ::/96 (other than ::1)
    if h[0] == 0 && h[1] == 0 && h[2] == 0 && h[3] == 0 && h[4] == 0 && h[5] == 0 {
        return HostClass::Metadata;
    }
    // IPv4-translated ::ffff:0:0/96 and ::ffff:0:0:0/96 (RFC 2765)
    if (h[0] == 0 && h[1] == 0 && h[2] == 0 && h[3] == 0 && h[4] == 0xffff && h[5] == 0)
        || (h[0] == 0 && h[1] == 0 && h[2] == 0 && h[3] == 0xffff && h[4] == 0 && h[5] == 0)
    {
        return HostClass::Metadata;
    }
    // Local-use NAT64 64:ff9b:1::/48 (RFC 8215)
    if h[0] == 0x0064 && h[1] == 0xff9b && h[2] == 0x0001 {
        return HostClass::Metadata;
    }
    // 6to4 2002::/16 (embeds IPv4)
    if h[0] == 0x2002 {
        return HostClass::Metadata;
    }
    // Teredo 2001::/32 (tunnels IPv4)
    if h[0] == 0x2001 && h[1] == 0x0000 {
        return HostClass::Metadata;
    }
    // Link-local fe80::/10
    if (h[0] & 0xffc0) == 0xfe80 {
        return HostClass::Metadata;
    }
    // Deprecated site-local fec0::/10
    if (h[0] & 0xffc0) == 0xfec0 {
        return HostClass::Metadata;
    }
    // Multicast ff00::/8
    if (h[0] & 0xff00) == 0xff00 {
        return HostClass::Metadata;
    }
    // AWS EC2 IPv6 IMDS fd00:ec2::254
    if h == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254] {
        return HostClass::Metadata;
    }
    // IPv4-mapped ::ffff:a.b.c.d or well-known NAT64 64:ff9b::a.b.c.d
    let is_mapped = h[0] == 0 && h[1] == 0 && h[2] == 0 && h[3] == 0 && h[4] == 0 && h[5] == 0xffff;
    let is_nat64 =
        h[0] == 0x0064 && h[1] == 0xff9b && h[2] == 0 && h[3] == 0 && h[4] == 0 && h[5] == 0;
    if is_mapped || is_nat64 {
        let v4 = [
            ((h[6] >> 8) & 0xff) as u8,
            (h[6] & 0xff) as u8,
            ((h[7] >> 8) & 0xff) as u8,
            (h[7] & 0xff) as u8,
        ];
        if is_metadata_ipv4(v4) {
            return HostClass::Metadata;
        }
        if is_private_or_loopback_ipv4(v4) {
            return HostClass::Local;
        }
        return HostClass::Public;
    }
    // Unique local fc00::/7
    if (h[0] & 0xfe00) == 0xfc00 {
        return HostClass::Local;
    }
    HostClass::Public
}

/// Classifies a bare IPv4 or IPv6 literal (e.g. from DNS resolution). Returns `None` if not an IP literal.
pub fn classify_ip_address(raw_ip: &str) -> Option<HostClass> {
    let ip = raw_ip.trim().to_ascii_lowercase();
    if ip.is_empty() {
        return None;
    }
    if ip.contains('%') {
        return Some(HostClass::Metadata);
    }
    if let Some(v4) = parse_ipv4_dotted_quad(&ip) {
        return Some(if is_metadata_ipv4(v4) {
            HostClass::Metadata
        } else if is_private_or_loopback_ipv4(v4) {
            HostClass::Local
        } else {
            HostClass::Public
        });
    }
    let inner = ip
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&ip);
    parse_ipv6_inner(inner).map(classify_ipv6)
}

pub fn classify_hostname(raw_hostname: &str) -> HostClass {
    let host = raw_hostname.to_ascii_lowercase();
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        return HostClass::Metadata;
    }
    if METADATA_HOSTS.contains(&host)
        || host == "instance-data"
        || host.starts_with("instance-data.")
        || host.ends_with(".instance-data")
        || host == "metadata"
        || host.starts_with("metadata.")
        || host.contains(".metadata.")
        || host.ends_with(".metadata")
        || host == "ec2.internal"
        || host.ends_with(".ec2.internal")
    {
        return HostClass::Metadata;
    }

    if let Some(v6) = parse_ipv6_bracketed(raw_hostname) {
        return classify_ipv6(v6);
    }
    if let Some(v4) = parse_ipv4_dotted_quad(host) {
        if is_metadata_ipv4(v4) {
            return HostClass::Metadata;
        }
        if is_private_or_loopback_ipv4(v4) {
            return HostClass::Local;
        }
        return HostClass::Public;
    }

    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".lan")
        || host.ends_with(".home.arpa")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        return HostClass::Local;
    }

    HostClass::Public
}

fn is_ip_literal_hostname(hostname: &str) -> bool {
    (hostname.starts_with('[') && hostname.ends_with(']'))
        || parse_ipv4_dotted_quad(hostname).is_some()
}

pub(crate) fn is_loopback_host(hostname: &str) -> bool {
    let lower = hostname.to_ascii_lowercase();
    if lower == "localhost" || lower == "[::1]" || lower == "::1" {
        return true;
    }
    matches!(parse_ipv4_dotted_quad(&lower), Some([127, _, _, _]))
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn has_unsafe_raw_path_segments(endpoint: &str) -> bool {
    if endpoint.contains('\\') {
        return true;
    }
    let Some(scheme_end) = endpoint.find("://") else {
        return false;
    };
    let after_scheme = &endpoint[scheme_end + 3..];
    let Some(path_start) = after_scheme.find('/') else {
        return false;
    };
    let rest = &after_scheme[path_start..];
    let raw_path = match rest.find(['?', '#']) {
        Some(idx) => &rest[..idx],
        None => rest,
    };
    for seg in raw_path.split('/') {
        if seg == "." || seg == ".." {
            return true;
        }
        let lower = seg.to_ascii_lowercase();
        if lower.contains("%2f") || lower.contains("%5c") {
            return true;
        }
        let Some(decoded) = percent_decode_utf8(seg) else {
            return true;
        };
        if decoded == "." || decoded == ".." {
            return true;
        }
    }
    false
}

/// Parses an HTTP(S) URL strictly (rejecting credentials, control chars, whitespace, fragments,
/// and malformed host/port). Normalizes WHATWG IPv4/IPv6 host literals and strips default ports.
pub fn parse_http_url(raw: &str, allow_query: bool) -> Result<ParsedHttpUrl, S3StorageError> {
    if raw.is_empty() || !is_printable_no_space(raw) || raw.contains('\\') {
        return Err(S3StorageError::InvalidEndpoint(
            "URL contains illegal characters or whitespace".into(),
        ));
    }
    if raw.contains('#') {
        return Err(S3StorageError::InvalidEndpoint(
            "URL must not contain a fragment".into(),
        ));
    }
    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        return Err(S3StorageError::InvalidEndpoint(
            "URL must start with http:// or https://".into(),
        ));
    };
    let scheme = raw_scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(S3StorageError::InvalidEndpoint(
            "URL scheme must be http or https".into(),
        ));
    }
    let default_port: u16 = if scheme == "https" { 443 } else { 80 };

    let (authority, path_and_query) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.is_empty() {
        return Err(S3StorageError::InvalidEndpoint("URL missing host".into()));
    }
    if authority.contains('@') {
        return Err(S3StorageError::InvalidEndpoint(
            "URL must not contain embedded credentials".into(),
        ));
    }

    let (raw_host, port_str) = if authority.starts_with('[') {
        let Some(end_bracket) = authority.find(']') else {
            return Err(S3StorageError::InvalidEndpoint(
                "unterminated IPv6 literal".into(),
            ));
        };
        let host_part = &authority[..=end_bracket];
        let after = &authority[end_bracket + 1..];
        if after.is_empty() {
            (host_part, None)
        } else if let Some(p) = after.strip_prefix(':') {
            (host_part, Some(p))
        } else {
            return Err(S3StorageError::InvalidEndpoint(
                "malformed IPv6 authority".into(),
            ));
        }
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if h.contains(':') {
            return Err(S3StorageError::InvalidEndpoint(
                "unbracketed IPv6 literal".into(),
            ));
        }
        (h, Some(p))
    } else {
        (authority, None)
    };

    if raw_host.is_empty() || raw_host.contains('%') {
        return Err(S3StorageError::InvalidEndpoint("invalid hostname".into()));
    }

    let port = match port_str {
        None => None,
        Some(p) => {
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return Err(S3StorageError::InvalidEndpoint("invalid port".into()));
            }
            let parsed: u16 = p
                .parse()
                .map_err(|_| S3StorageError::InvalidEndpoint("port out of range".into()))?;
            if parsed == 0 {
                return Err(S3StorageError::InvalidEndpoint("port cannot be 0".into()));
            }
            if parsed == default_port {
                None
            } else {
                Some(parsed)
            }
        }
    };

    let hostname = if raw_host.starts_with('[') {
        let hextets = parse_ipv6_bracketed(raw_host)
            .ok_or_else(|| S3StorageError::InvalidEndpoint("invalid IPv6 literal".into()))?;
        let addr = Ipv6Addr::from(hextets);
        format!("[{addr}]")
    } else {
        let lower = raw_host.to_ascii_lowercase();
        match parse_whatwg_ipv4(&lower) {
            Ok(Some([a, b, c, d])) => format!("{a}.{b}.{c}.{d}"),
            Ok(None) => {
                // Validate domain characters (ASCII hostname labels)
                if lower.starts_with('.')
                    || lower.contains("..")
                    || !lower
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
                {
                    return Err(S3StorageError::InvalidEndpoint("invalid hostname".into()));
                }
                lower
            }
            Err(()) => {
                return Err(S3StorageError::InvalidEndpoint(
                    "invalid IPv4 literal".into(),
                ));
            }
        }
    };

    let (raw_path, query) = if path_and_query.is_empty() {
        ("/", None)
    } else if let Some(q_idx) = path_and_query.find('?') {
        if !allow_query {
            return Err(S3StorageError::InvalidEndpoint(
                "URL must not contain query parameters".into(),
            ));
        }
        let p = if q_idx == 0 {
            "/"
        } else {
            &path_and_query[..q_idx]
        };
        (p, Some(path_and_query[q_idx + 1..].to_owned()))
    } else {
        (path_and_query, None)
    };

    if !raw_path.starts_with('/') {
        return Err(S3StorageError::InvalidEndpoint("invalid path".into()));
    }

    Ok(ParsedHttpUrl {
        scheme,
        hostname,
        port,
        path: raw_path.to_owned(),
        query,
    })
}

/// Validates an S3 endpoint URL under Bosun's SSRF and TLS rules (§3.6.1).
/// - Cloud metadata and link-local addresses are ALWAYS blocked, even with `allow_insecure_local == true`.
/// - Default mode requires public `https://` only.
/// - `allow_insecure_local == true` permits `http://` or `https://` to loopback / RFC1918 / local hosts
///   (never public HTTP).
pub fn validate_s3_endpoint_url(
    endpoint: &str,
    allow_insecure_local: bool,
) -> Result<ParsedHttpUrl, S3StorageError> {
    if endpoint.is_empty() || endpoint.len() > USER_S3_MAX_ENDPOINT_CHARS {
        return Err(S3StorageError::InvalidEndpoint(
            "endpoint is empty or exceeds 512 chars".into(),
        ));
    }
    if !is_printable_no_space(endpoint) {
        return Err(S3StorageError::InvalidEndpoint(
            "endpoint contains illegal characters or whitespace".into(),
        ));
    }
    if has_unsafe_raw_path_segments(endpoint) {
        return Err(S3StorageError::InvalidEndpoint(
            "endpoint path must not contain relative segments or illegal escapes".into(),
        ));
    }

    let url = parse_http_url(endpoint, false)?;
    if url.path.split('/').any(|seg| seg == "." || seg == "..") {
        return Err(S3StorageError::InvalidEndpoint(
            "endpoint path must not contain relative segments".into(),
        ));
    }

    let kind = classify_hostname(&url.hostname);
    if kind == HostClass::Metadata {
        return Err(S3StorageError::MetadataBlocked(
            "cloud metadata or link-local address blocked".into(),
        ));
    }
    if url.scheme == "http" {
        if !allow_insecure_local {
            return Err(S3StorageError::InsecureHttp(
                "HTTPS required unless allowInsecureLocal is enabled".into(),
            ));
        }
        if kind != HostClass::Local {
            return Err(S3StorageError::InsecureHttp(
                "public endpoints must use HTTPS".into(),
            ));
        }
    }
    if kind == HostClass::Local && !allow_insecure_local {
        return Err(S3StorageError::PrivateAddressBlocked(
            "loopback or private address blocked unless allowInsecureLocal is enabled".into(),
        ));
    }

    Ok(url)
}

/// Validates and normalizes `UserS3StorageConfig` (§6.1 `settings.storage.s3`).
/// - `strict == true` (writers): rejects unknown fields.
/// - `strict == false` (readers): ignores extra keys on `v == 1` for forward compatibility.
pub fn parse_user_s3_storage_config(
    raw: &Value,
    strict: bool,
) -> Result<UserS3StorageConfig, S3StorageError> {
    let Some(obj) = raw.as_object() else {
        return Err(S3StorageError::InvalidConfig(
            "user S3 config must be an object".into(),
        ));
    };
    if strict {
        for key in obj.keys() {
            if !KNOWN_S3_CONFIG_FIELDS.contains(&key.as_str()) {
                return Err(S3StorageError::InvalidConfig(format!(
                    "unknown user S3 config field: {key}"
                )));
            }
        }
    }
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(S3StorageError::InvalidConfig(
            "unsupported user S3 config version".into(),
        ));
    }
    let storage_id = obj
        .get("storageId")
        .and_then(Value::as_str)
        .filter(|s| is_user_s3_storage_id(s))
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid user S3 storageId".into()))?
        .to_owned();
    let enabled = obj
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| S3StorageError::InvalidConfig("enabled must be a boolean".into()))?;
    let provider = match obj.get("provider").and_then(Value::as_str) {
        Some("aws") => S3Provider::Aws,
        Some("r2") => S3Provider::R2,
        Some("minio") => S3Provider::Minio,
        Some("custom") => S3Provider::Custom,
        _ => return Err(S3StorageError::InvalidConfig("invalid S3 provider".into())),
    };
    let force_path_style = obj
        .get("forcePathStyle")
        .and_then(Value::as_bool)
        .ok_or_else(|| S3StorageError::InvalidConfig("forcePathStyle must be a boolean".into()))?;
    let allow_insecure_local = obj
        .get("allowInsecureLocal")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            S3StorageError::InvalidConfig("allowInsecureLocal must be a boolean".into())
        })?;

    let raw_endpoint = obj
        .get("endpoint")
        .and_then(Value::as_str)
        .ok_or_else(|| S3StorageError::InvalidConfig("endpoint must be a string".into()))?;
    let parsed_url = validate_s3_endpoint_url(raw_endpoint, allow_insecure_local)?;
    let normalized_endpoint = if parsed_url.path == "/" {
        parsed_url.origin()
    } else {
        format!(
            "{}{}",
            parsed_url.origin(),
            parsed_url.path.trim_end_matches('/')
        )
    };

    let region = obj
        .get("region")
        .and_then(Value::as_str)
        .filter(|r| is_valid_s3_region(r))
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid S3 region".into()))?
        .to_owned();
    let bucket = obj
        .get("bucket")
        .and_then(Value::as_str)
        .filter(|b| is_valid_s3_bucket(b))
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid S3 bucket".into()))?
        .to_owned();
    let raw_prefix = obj
        .get("prefix")
        .and_then(Value::as_str)
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid S3 prefix".into()))?;
    let prefix = normalize_s3_prefix(raw_prefix)?;

    let access_key_id = obj
        .get("accessKeyId")
        .and_then(Value::as_str)
        .filter(|k| {
            !k.is_empty() && k.len() <= USER_S3_MAX_ACCESS_KEY_CHARS && is_printable_no_space(k)
        })
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid S3 accessKeyId".into()))?
        .to_owned();
    let secret_access_key = obj
        .get("secretAccessKey")
        .and_then(Value::as_str)
        .filter(|k| {
            !k.is_empty() && k.len() <= USER_S3_MAX_SECRET_KEY_CHARS && is_printable_no_space(k)
        })
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid S3 secretAccessKey".into()))?
        .to_owned();

    let updated_at = obj
        .get("updatedAt")
        .and_then(Value::as_u64)
        .filter(|&n| n <= MAX_SAFE_INTEGER)
        .ok_or_else(|| S3StorageError::InvalidConfig("invalid updatedAt".into()))?;
    let key_rotated_at = match obj.get("keyRotatedAt") {
        None => None,
        Some(v) => Some(
            v.as_u64()
                .filter(|&n| n <= MAX_SAFE_INTEGER)
                .ok_or_else(|| S3StorageError::InvalidConfig("invalid keyRotatedAt".into()))?,
        ),
    };

    let config = UserS3StorageConfig {
        v: 1,
        storage_id,
        enabled,
        provider,
        endpoint: normalized_endpoint,
        region,
        bucket,
        prefix,
        access_key_id,
        secret_access_key,
        force_path_style,
        allow_insecure_local,
        updated_at,
        key_rotated_at,
    };

    let canon = canonical_bytes(&config)
        .map_err(|_| S3StorageError::InvalidConfig("canonicalization failed".into()))?;
    if canon.len() > USER_S3_MAX_VALUE_BYTES {
        return Err(S3StorageError::InvalidConfig(
            "user S3 config exceeds 16 KiB bound".into(),
        ));
    }

    Ok(config)
}

fn is_valid_s3_region(r: &str) -> bool {
    if r.is_empty() || r.len() > USER_S3_MAX_REGION_CHARS {
        return false;
    }
    let bytes = r.as_bytes();
    (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_valid_s3_bucket(b: &str) -> bool {
    if b.len() < USER_S3_MIN_BUCKET_CHARS
        || b.len() > USER_S3_MAX_BUCKET_CHARS
        || b.contains("..")
    {
        return false;
    }
    let bytes = b.as_bytes();
    let is_alnum_lower = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    is_alnum_lower(bytes[0])
        && is_alnum_lower(bytes[bytes.len() - 1])
        && bytes
            .iter()
            .all(|&c| is_alnum_lower(c) || c == b'.' || c == b'-')
}

// ---------------------------------------------------------------------------
// RFC 3986 Encoding, S3 Object URL Resolution & AWS SigV4
// ---------------------------------------------------------------------------

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn encode_rfc3986(value: &str) -> String {
    const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for &b in value.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX_UPPER[(b >> 4) as usize] as char);
            out.push(HEX_UPPER[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn encode_s3_path(key: &str) -> String {
    key.split('/')
        .map(encode_rfc3986)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_uri_path_segments(pathname: &str) -> String {
    if pathname.is_empty() || pathname == "/" {
        return "/".to_owned();
    }
    pathname
        .split('/')
        .map(|seg| {
            if seg.is_empty() {
                String::new()
            } else {
                match percent_decode_utf8(seg) {
                    Some(decoded) => encode_rfc3986(&decoded),
                    None => encode_rfc3986(seg),
                }
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn decode_query_component(raw: &str) -> String {
    let plus_replaced = raw.replace('+', " ");
    percent_decode_utf8(&plus_replaced).unwrap_or(plus_replaced)
}

/// Resolves the exact S3 object URL (path-style or virtual-hosted style) and re-checks SSRF rules.
pub fn resolve_s3_object_url(
    config: &UserS3StorageConfig,
    object_key: &str,
) -> Result<ParsedHttpUrl, S3StorageError> {
    let base = validate_s3_endpoint_url(&config.endpoint, config.allow_insecure_local)?;
    let raw_base_path = if base.path == "/" {
        ""
    } else {
        base.path.trim_end_matches('/')
    };
    let base_path = if raw_base_path.is_empty() {
        String::new()
    } else {
        encode_uri_path_segments(raw_base_path)
    };
    let encoded_key = encode_s3_path(object_key);

    if config.force_path_style {
        return Ok(ParsedHttpUrl {
            scheme: base.scheme,
            hostname: base.hostname,
            port: base.port,
            path: format!("{base_path}/{}/{encoded_key}", encode_rfc3986(&config.bucket)),
            query: None,
        });
    }

    if is_ip_literal_hostname(&base.hostname) {
        return Err(S3StorageError::PathStyleRequired(
            "path-style addressing is required for IP literal endpoints".into(),
        ));
    }

    let virtual_hostname = format!("{}.{}", config.bucket, base.hostname);
    let virtual_origin = match base.port {
        Some(p) => format!("{}://{virtual_hostname}:{p}", base.scheme),
        None => format!("{}://{virtual_hostname}", base.scheme),
    };
    validate_s3_endpoint_url(&virtual_origin, config.allow_insecure_local)?;

    Ok(ParsedHttpUrl {
        scheme: base.scheme,
        hostname: virtual_hostname,
        port: base.port,
        path: format!("{base_path}/{encoded_key}"),
        query: None,
    })
}

/// Produces exact AWS Signature Version 4 headers (`x-amz-date`, `x-amz-content-sha256`,
/// `Authorization`) matching `packages/crypto/src/s3-client.ts:signS3Request`.
pub fn sign_s3_request(
    method: &str,
    url: &ParsedHttpUrl,
    region: &str,
    access_key_id: &str,
    secret_access_key: &str,
    payload: &[u8],
    now: DateTime<Utc>,
) -> Vec<(String, String)> {
    let date_stamp = now.format("%Y%m%d").to_string();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let payload_hash = if payload.is_empty() {
        EMPTY_PAYLOAD_SHA256_HEX.to_owned()
    } else {
        hex_lower(&sha256_parts(&[payload]))
    };

    let host = url.host_header();
    let canonical_uri = encode_uri_path_segments(if url.path.is_empty() { "/" } else { &url.path });

    let canonical_query = match &url.query {
        None => String::new(),
        Some(q) if q.is_empty() => String::new(),
        Some(q) => {
            let mut pairs: Vec<(String, String)> = q
                .split('&')
                .filter(|seg| !seg.is_empty())
                .map(|seg| match seg.split_once('=') {
                    Some((k, v)) => (
                        encode_rfc3986(&decode_query_component(k)),
                        encode_rfc3986(&decode_query_component(v)),
                    ),
                    None => (encode_rfc3986(&decode_query_component(seg)), String::new()),
                })
                .collect();
            pairs.sort();
            pairs
                .into_iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("&")
        }
    };

    let canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let method_upper = method.to_ascii_uppercase();
    let canonical_request = format!(
        "{method_upper}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );

    let scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let canonical_hash = hex_lower(&sha256_parts(&[canonical_request.as_bytes()]));
    let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}");

    let k_date = hmac_sha256(
        format!("AWS4{secret_access_key}").as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex_lower(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    vec![
        ("x-amz-date".to_owned(), amz_date),
        ("x-amz-content-sha256".to_owned(), payload_hash),
        (
            "Authorization".to_owned(),
            format!(
                "AWS4-HMAC-SHA256 Credential={access_key_id}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
            ),
        ),
    ]
}

// ---------------------------------------------------------------------------
// DaemonUserS3Storage (Thread-Safe Manager + 0600 Cache Persistence)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize)]
struct StoredS3File {
    account: String,
    config: Value,
}

#[derive(Default)]
struct DaemonS3Inner {
    current: Option<UserS3StorageConfig>,
    current_canonical: Option<String>,
    known_prefixes: HashMap<String, String>,
}

/// Manages the daemon's locally cached (`0600`) user S3 configuration synchronized from
/// encrypted account settings (`settings.storage.s3`).
pub struct DaemonUserS3Storage {
    home: PathBuf,
    account: String,
    file_path: PathBuf,
    state: RwLock<DaemonS3Inner>,
}

impl DaemonUserS3Storage {
    pub fn new(home: PathBuf, account: String) -> Self {
        let file_path = home.join(S3_CACHE_FILENAME);
        Self {
            home,
            account,
            file_path,
            state: RwLock::new(DaemonS3Inner::default()),
        }
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn account(&self) -> &str {
        &self.account
    }

    /// Loads `<home>/s3-storage.json`, ignoring missing files, account mismatches, or invalid JSON.
    pub fn load_cached(&self) {
        let Ok(raw_bytes) = fs::read(&self.file_path) else {
            return;
        };
        let Ok(stored) = serde_json::from_slice::<StoredS3File>(&raw_bytes) else {
            return;
        };
        if stored.account != self.account {
            return;
        }
        let Ok(config) = parse_user_s3_storage_config(&stored.config, false) else {
            return;
        };
        self.install_in_memory(config);
    }

    /// Applies an optional `settings.storage.s3` JSON value. Returns `true` if state changed.
    /// Clears config and deletes `<home>/s3-storage.json` when `None`, `null`, or unsupported/invalid.
    pub fn apply_setting_value(&self, value: Option<&Value>) -> bool {
        let Some(val) = value.filter(|v| !v.is_null()) else {
            return self.clear();
        };
        let Ok(config) = parse_user_s3_storage_config(val, false) else {
            return self.clear();
        };
        let Ok(next_canonical) = canonicalize(&config) else {
            return self.clear();
        };
        {
            let guard = self.state.read().unwrap();
            if guard.current_canonical.as_deref() == Some(next_canonical.as_str()) {
                return false;
            }
        }
        self.install_in_memory(config.clone());
        self.persist(&config);
        true
    }

    /// Directly installs or clears a config (validating & persisting `0600` atomically).
    pub fn set_config(&self, config: Option<UserS3StorageConfig>) -> Result<(), S3StorageError> {
        let Some(cfg) = config else {
            self.clear();
            return Ok(());
        };
        let raw = serde_json::to_value(&cfg)
            .map_err(|e| S3StorageError::InvalidConfig(e.to_string()))?;
        let parsed = parse_user_s3_storage_config(&raw, false)?;
        self.install_in_memory(parsed.clone());
        self.persist(&parsed);
        Ok(())
    }

    /// Active config for new uploads (only when `enabled == true`).
    pub fn active_upload_config(&self) -> Option<UserS3StorageConfig> {
        let guard = self.state.read().unwrap();
        guard
            .current
            .as_ref()
            .filter(|c| c.enabled)
            .cloned()
    }

    /// Config for reading/deleting objects matching `storage_id` (even while `enabled == false`).
    pub fn config_for_storage_id(&self, storage_id: &str) -> Option<UserS3StorageConfig> {
        let guard = self.state.read().unwrap();
        guard
            .current
            .as_ref()
            .filter(|c| c.storage_id == storage_id)
            .cloned()
    }

    /// Normalized prefix for `storage_id` when known.
    pub fn prefix_for_storage_id(&self, storage_id: &str) -> Option<String> {
        let guard = self.state.read().unwrap();
        if let Some(cfg) = guard.current.as_ref().filter(|c| c.storage_id == storage_id) {
            return Some(cfg.prefix.clone());
        }
        guard.known_prefixes.get(storage_id).cloned()
    }

    pub fn current_config(&self) -> Option<UserS3StorageConfig> {
        self.state.read().unwrap().current.clone()
    }

    fn install_in_memory(&self, config: UserS3StorageConfig) {
        let canon = canonicalize(&config).ok();
        let mut guard = self.state.write().unwrap();
        guard
            .known_prefixes
            .insert(config.storage_id.clone(), config.prefix.clone());
        guard.current_canonical = canon;
        guard.current = Some(config);
    }

    fn persist(&self, config: &UserS3StorageConfig) {
        let tmp = self.home.join(format!(
            "{S3_CACHE_FILENAME}.tmp-{}",
            b64u(&random_bytes::<12>())
        ));
        let write_result = (|| -> std::io::Result<()> {
            fs::create_dir_all(&self.home)?;
            let _ = fs::set_permissions(&self.home, fs::Permissions::from_mode(0o700));
            let body = serde_json::to_vec(&json!({
                "account": self.account,
                "config": config,
            }))
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            file.write_all(&body)?;
            file.sync_all()?;
            drop(file);
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
            fs::rename(&tmp, &self.file_path)?;
            Ok(())
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }

    fn clear(&self) -> bool {
        let changed = {
            let mut guard = self.state.write().unwrap();
            let had = guard.current.is_some();
            guard.current = None;
            guard.current_canonical = None;
            had
        };
        let _ = fs::remove_file(&self.file_path);
        changed
    }
}

// ---------------------------------------------------------------------------
// Secure HTTP/HTTPS Transport (Zero Extra Crates)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        let needle = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(k, _)| k == &needle)
            .map(|(_, v)| v.as_str())
    }
}

struct TmpFileGuard(PathBuf);

impl Drop for TmpFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn create_private_temp_file(prefix: &str, contents: Option<&[u8]>) -> Result<TmpFileGuard, S3StorageError> {
    let path = std::env::temp_dir().join(format!(
        "bosun-{prefix}-{}.tmp",
        b64u(&random_bytes::<12>())
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    if let Some(bytes) = contents {
        file.write_all(bytes)?;
        file.flush()?;
    }
    drop(file);
    let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    Ok(TmpFileGuard(path))
}

fn escape_curl_config_str(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    out
}

fn validate_http_method_and_headers(
    method: &str,
    headers: &[(String, String)],
) -> Result<String, S3StorageError> {
    let m = method.to_ascii_uppercase();
    if !matches!(m.as_str(), "GET" | "PUT" | "POST" | "DELETE" | "HEAD") {
        return Err(S3StorageError::InvalidConfig("unsupported HTTP method".into()));
    }
    for (k, v) in headers {
        if k.is_empty()
            || k.bytes()
                .any(|b| b <= 0x1f || b == 0x7f || b == b':' || b == b' ')
        {
            return Err(S3StorageError::InvalidConfig("invalid HTTP header name".into()));
        }
        if v.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
            return Err(S3StorageError::InvalidConfig(
                "invalid HTTP header value".into(),
            ));
        }
    }
    Ok(m)
}

fn parse_http_header_block(raw: &[u8]) -> Result<(u16, Vec<(String, String)>), S3StorageError> {
    let text = std::str::from_utf8(raw)
        .map_err(|_| S3StorageError::NetworkError("non-UTF8 HTTP response headers".into()))?;
    let mut lines = text.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| S3StorageError::NetworkError("missing HTTP status line".into()))?;
    let mut status_parts = status_line.split_whitespace();
    let proto = status_parts.next().unwrap_or("");
    if !proto.starts_with("HTTP/") {
        return Err(S3StorageError::NetworkError("malformed HTTP status line".into()));
    }
    let status = status_parts
        .next()
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| S3StorageError::NetworkError("invalid HTTP status code".into()))?;

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_ascii_lowercase(), value.trim().to_owned()));
        }
    }
    Ok((status, headers))
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    initial: &[u8],
    max_bytes: usize,
    is_success: bool,
) -> Result<Vec<u8>, S3StorageError> {
    let mut buf = initial.to_vec();
    let mut decoded = Vec::new();
    let mut pos = 0usize;
    let mut tmp = [0u8; 8192];

    loop {
        // Find chunk-size line ending with \r\n
        let line_end = loop {
            if let Some(rel) = buf[pos..].windows(2).position(|w| w == b"\r\n") {
                break pos + rel;
            }
            if buf.len() - pos > 1024 {
                return Err(S3StorageError::NetworkError("malformed chunk header".into()));
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| S3StorageError::NetworkError(format!("read failed: {e}")))?;
            if n == 0 {
                return Err(S3StorageError::IntegrityFailed(
                    "truncated chunked HTTP response".into(),
                ));
            }
            buf.extend_from_slice(&tmp[..n]);
        };

        let size_line = std::str::from_utf8(&buf[pos..line_end])
            .map_err(|_| S3StorageError::NetworkError("invalid chunk size line".into()))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| S3StorageError::NetworkError("invalid chunk hex size".into()))?;
        pos = line_end + 2;

        if chunk_size == 0 {
            return Ok(decoded);
        }

        if is_success && decoded.len().saturating_add(chunk_size) > max_bytes {
            return Err(S3StorageError::SizeExceeded(
                "chunked response exceeds maximum allowed size".into(),
            ));
        }

        let need_end = pos
            .checked_add(chunk_size)
            .and_then(|v| v.checked_add(2))
            .ok_or_else(|| S3StorageError::SizeExceeded("chunk length overflow".into()))?;

        while buf.len() < need_end {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| S3StorageError::NetworkError(format!("read failed: {e}")))?;
            if n == 0 {
                return Err(S3StorageError::IntegrityFailed(
                    "truncated chunked HTTP body".into(),
                ));
            }
            buf.extend_from_slice(&tmp[..n]);
            if !is_success && decoded.len() + (buf.len().saturating_sub(pos)) >= max_bytes {
                let take = max_bytes.saturating_sub(decoded.len());
                let avail = buf.len().saturating_sub(pos).min(take);
                decoded.extend_from_slice(&buf[pos..pos + avail]);
                return Ok(decoded);
            }
        }

        if &buf[pos + chunk_size..pos + chunk_size + 2] != b"\r\n" {
            return Err(S3StorageError::NetworkError("missing chunk CRLF".into()));
        }
        let take = if is_success {
            chunk_size
        } else {
            chunk_size.min(max_bytes.saturating_sub(decoded.len()))
        };
        decoded.extend_from_slice(&buf[pos..pos + take]);
        pos = need_end;

        if !is_success && decoded.len() >= max_bytes {
            return Ok(decoded);
        }

        if pos > 65536 {
            buf.drain(..pos);
            pos = 0;
        }
    }
}

async fn http_request_loopback(
    method: &str,
    url: &ParsedHttpUrl,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    max_response_bytes: usize,
    timeout: Duration,
) -> Result<HttpResponse, S3StorageError> {
    let deadline = Instant::now() + timeout;
    let remaining = || -> Result<Duration, S3StorageError> {
        let now = Instant::now();
        if now >= deadline {
            Err(S3StorageError::Timeout("HTTP request timed out".into()))
        } else {
            Ok(deadline - now)
        }
    };

    let mut stream = tokio::time::timeout(remaining()?, TcpStream::connect(url.connect_addr()))
        .await
        .map_err(|_| S3StorageError::Timeout("HTTP connect timed out".into()))?
        .map_err(|e| S3StorageError::NetworkError(format!("HTTP connect failed: {e}")))?;

    let mut req = String::new();
    req.push_str(&format!("{method} {} HTTP/1.1\r\n", url.request_target()));
    let has_host = headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("host"));
    if !has_host {
        req.push_str(&format!("Host: {}\r\n", url.host_header()));
    }
    let has_content_length = headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case("content-length"));
    for (k, v) in headers {
        if !k.eq_ignore_ascii_case("connection") {
            req.push_str(&format!("{k}: {v}\r\n"));
        }
    }
    if !has_content_length {
        if let Some(b) = body {
            req.push_str(&format!("Content-Length: {}\r\n", b.len()));
        } else if matches!(method, "PUT" | "POST") {
            req.push_str("Content-Length: 0\r\n");
        }
    }
    req.push_str("Connection: close\r\n\r\n");

    tokio::time::timeout(remaining()?, async {
        stream.write_all(req.as_bytes()).await?;
        if let Some(b) = body {
            if !b.is_empty() {
                stream.write_all(b).await?;
            }
        }
        stream.flush().await
    })
    .await
    .map_err(|_| S3StorageError::Timeout("HTTP write timed out".into()))?
    .map_err(|e| S3StorageError::NetworkError(format!("HTTP write failed: {e}")))?;

    // Read headers
    let mut raw = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    let header_end = tokio::time::timeout(remaining()?, async {
        loop {
            if let Some(idx) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                return Ok::<usize, S3StorageError>(idx);
            }
            if raw.len() >= MAX_HTTP_HEADER_BYTES {
                return Err(S3StorageError::NetworkError(
                    "HTTP response headers exceed limit".into(),
                ));
            }
            let n = stream
                .read(&mut chunk)
                .await
                .map_err(|e| S3StorageError::NetworkError(format!("HTTP read failed: {e}")))?;
            if n == 0 {
                return Err(S3StorageError::NetworkError(
                    "unexpected EOF while reading HTTP headers".into(),
                ));
            }
            raw.extend_from_slice(&chunk[..n]);
        }
    })
    .await
    .map_err(|_| S3StorageError::Timeout("HTTP header read timed out".into()))??;

    let (status, resp_headers) = parse_http_header_block(&raw[..header_end])?;
    let initial_body = &raw[header_end + 4..];

    if method == "HEAD" || status == 204 || status == 304 || (100..200).contains(&status) {
        return Ok(HttpResponse {
            status,
            headers: resp_headers,
            body: Vec::new(),
        });
    }

    let is_success = (200..300).contains(&status);
    let body_cap = if is_success {
        max_response_bytes
    } else {
        max_response_bytes.max(MAX_ERROR_BODY_BYTES)
    };

    let is_chunked = resp_headers
        .iter()
        .any(|(k, v)| k == "transfer-encoding" && v.to_ascii_lowercase().contains("chunked"));

    if is_chunked {
        let decoded = tokio::time::timeout(
            remaining()?,
            read_chunked_body(&mut stream, initial_body, body_cap, is_success),
        )
        .await
        .map_err(|_| S3StorageError::Timeout("HTTP chunked body timed out".into()))??;
        return Ok(HttpResponse {
            status,
            headers: resp_headers,
            body: decoded,
        });
    }

    // Parse optional Content-Length (reject conflicting duplicates)
    let mut declared_len: Option<usize> = None;
    for (k, v) in &resp_headers {
        if k == "content-length" {
            let parsed = v.parse::<usize>().map_err(|_| {
                S3StorageError::NetworkError("invalid Content-Length header".into())
            })?;
            if let Some(prev) = declared_len {
                if prev != parsed {
                    return Err(S3StorageError::NetworkError(
                        "conflicting Content-Length headers".into(),
                    ));
                }
            } else {
                declared_len = Some(parsed);
            }
        }
    }

    if let Some(expected_len) = declared_len {
        if is_success && expected_len > max_response_bytes {
            return Err(S3StorageError::SizeExceeded(
                "response Content-Length exceeds maximum allowed size".into(),
            ));
        }
        let target_len = expected_len.min(body_cap);
        let mut resp_body = Vec::with_capacity(target_len.min(1024 * 1024));
        let take_init = initial_body.len().min(target_len);
        resp_body.extend_from_slice(&initial_body[..take_init]);
        if is_success && initial_body.len() > expected_len {
            return Err(S3StorageError::SizeExceeded(
                "response body exceeded declared Content-Length".into(),
            ));
        }
        if resp_body.len() < target_len {
            tokio::time::timeout(remaining()?, async {
                let mut buf = [0u8; 8192];
                while resp_body.len() < target_len {
                    let want = (target_len - resp_body.len()).min(buf.len());
                    let n = stream.read(&mut buf[..want]).await.map_err(|e| {
                        S3StorageError::NetworkError(format!("HTTP body read failed: {e}"))
                    })?;
                    if n == 0 {
                        if is_success {
                            return Err(S3StorageError::IntegrityFailed(
                                "truncated HTTP response body".into(),
                            ));
                        }
                        break;
                    }
                    resp_body.extend_from_slice(&buf[..n]);
                }
                Ok::<(), S3StorageError>(())
            })
            .await
            .map_err(|_| S3StorageError::Timeout("HTTP body read timed out".into()))??;
        }
        return Ok(HttpResponse {
            status,
            headers: resp_headers,
            body: resp_body,
        });
    }

    // Connection-close framing without Content-Length
    if is_success && initial_body.len() > max_response_bytes {
        return Err(S3StorageError::SizeExceeded(
            "response body exceeds maximum allowed size".into(),
        ));
    }
    let mut resp_body = Vec::new();
    let take_init = initial_body.len().min(body_cap);
    resp_body.extend_from_slice(&initial_body[..take_init]);
    if is_success || resp_body.len() < body_cap {
        tokio::time::timeout(remaining()?, async {
            let mut buf = [0u8; 8192];
            loop {
                let n = stream.read(&mut buf).await.map_err(|e| {
                    S3StorageError::NetworkError(format!("HTTP body read failed: {e}"))
                })?;
                if n == 0 {
                    break;
                }
                if is_success && resp_body.len().saturating_add(n) > max_response_bytes {
                    return Err(S3StorageError::SizeExceeded(
                        "response body exceeds maximum allowed size".into(),
                    ));
                }
                let take = n.min(body_cap.saturating_sub(resp_body.len()));
                resp_body.extend_from_slice(&buf[..take]);
                if !is_success && resp_body.len() >= body_cap {
                    break;
                }
            }
            Ok::<(), S3StorageError>(())
        })
        .await
        .map_err(|_| S3StorageError::Timeout("HTTP body read timed out".into()))??;
    }

    Ok(HttpResponse {
        status,
        headers: resp_headers,
        body: resp_body,
    })
}

fn parse_curl_dumped_headers(raw: &[u8]) -> (Option<u16>, Vec<(String, String)>) {
    let text = String::from_utf8_lossy(raw);
    let mut last_block: Option<(u16, Vec<(String, String)>)> = None;
    let normalized = text.replace("\r\n", "\n");
    for block in normalized.split("\n\n") {
        let trimmed = block.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut lines = trimmed.lines();
        let Some(first) = lines.next() else {
            continue;
        };
        if !first.starts_with("HTTP/") {
            continue;
        }
        let Some(code) = first
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
        else {
            continue;
        };
        let mut hdrs = Vec::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                hdrs.push((k.trim().to_ascii_lowercase(), v.trim().to_owned()));
            }
        }
        last_block = Some((code, hdrs));
    }
    match last_block {
        Some((c, h)) => (Some(c), h),
        None => (None, Vec::new()),
    }
}

async fn http_request_via_curl(
    method: &str,
    url: &ParsedHttpUrl,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    allow_insecure_http: bool,
    max_response_bytes: usize,
    timeout: Duration,
) -> Result<HttpResponse, S3StorageError> {
    let proto_arg = if url.scheme == "https" {
        "=https"
    } else if allow_insecure_http {
        "=http,https"
    } else {
        return Err(S3StorageError::InsecureHttp(
            "HTTPS required for non-local requests".into(),
        ));
    };

    let req_guard = match body {
        Some(bytes) => Some(create_private_temp_file("s3-req", Some(bytes))?),
        None => None,
    };
    let resp_body_guard = create_private_temp_file("s3-resp", None)?;
    let resp_hdr_guard = create_private_temp_file("s3-hdr", None)?;

    let max_time_secs = timeout.as_secs().max(5).to_string();
    let curl_cap = max_response_bytes
        .max(MAX_CONTROL_RESPONSE_BYTES)
        .min(MAX_BLOB_PLAINTEXT_BYTES + 2 * 1024 * 1024)
        .to_string();

    // ZERO secrets, headers, or URLs in command argv — passed solely via stdin `-K -`.
    let mut child = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "--proto",
            proto_arg,
            "--max-redirs",
            "0",
            "--connect-timeout",
            "15",
            "--max-time",
            &max_time_secs,
            "--max-filesize",
            &curl_cap,
            "-X",
            method,
            "-w",
            "%{http_code}",
            "-K",
            "-",
        ])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LC_ALL", "C")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| S3StorageError::NetworkError(format!("curl spawn failed: {e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        let mut cfg = String::new();
        cfg.push_str(&format!(
            "url = \"{}\"\n",
            escape_curl_config_str(&url.to_url_string())
        ));
        cfg.push_str(&format!(
            "output = \"{}\"\n",
            escape_curl_config_str(&resp_body_guard.0.to_string_lossy())
        ));
        cfg.push_str(&format!(
            "dump-header = \"{}\"\n",
            escape_curl_config_str(&resp_hdr_guard.0.to_string_lossy())
        ));
        cfg.push_str("header = \"Expect:\"\n");
        for (k, v) in headers {
            cfg.push_str(&format!(
                "header = \"{}: {}\"\n",
                escape_curl_config_str(k),
                escape_curl_config_str(v)
            ));
        }
        if let Some(ref req_file) = req_guard {
            cfg.push_str(&format!(
                "data-binary = \"@{}\"\n",
                escape_curl_config_str(&req_file.0.to_string_lossy())
            ));
        } else if matches!(method, "PUT" | "POST") {
            cfg.push_str("header = \"Content-Length: 0\"\n");
        }
        let _ = stdin.write_all(cfg.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(timeout + Duration::from_secs(2), child.wait_with_output())
        .await
        .map_err(|_| S3StorageError::Timeout("HTTPS request timed out".into()))?
        .map_err(|e| S3StorageError::NetworkError(format!("curl execution failed: {e}")))?;

    if !output.status.success() {
        let exit_code = output.status.code().unwrap_or(-1);
        return Err(match exit_code {
            28 => S3StorageError::Timeout("HTTP transfer timed out".into()),
            35 | 51 | 58 | 60 | 77 | 83 => {
                S3StorageError::TlsError("TLS certificate or handshake verification failed".into())
            }
            47 => S3StorageError::RedirectBlocked("server returned redirect".into()),
            63 => S3StorageError::SizeExceeded("response exceeded maximum allowed size".into()),
            _ => S3StorageError::NetworkError(format!(
                "HTTP transport failed (exit code {exit_code})"
            )),
        });
    }

    let hdr_bytes = fs::read(&resp_hdr_guard.0).unwrap_or_default();
    let (hdr_status, resp_headers) = parse_curl_dumped_headers(&hdr_bytes);
    let stdout_status = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|&c| c > 0);
    let status = hdr_status
        .or(stdout_status)
        .ok_or_else(|| S3StorageError::NetworkError("missing HTTP status code".into()))?;

    let is_success = (200..300).contains(&status);
    let meta = fs::metadata(&resp_body_guard.0)?;
    let actual_len = meta.len() as usize;
    if is_success && actual_len > max_response_bytes {
        return Err(S3StorageError::SizeExceeded(
            "response body exceeds maximum allowed size".into(),
        ));
    }

    let mut resp_body = fs::read(&resp_body_guard.0)?;
    if !is_success && resp_body.len() > max_response_bytes.max(MAX_ERROR_BODY_BYTES) {
        resp_body.truncate(max_response_bytes.max(MAX_ERROR_BODY_BYTES));
    }

    Ok(HttpResponse {
        status,
        headers: resp_headers,
        body: resp_body,
    })
}

/// Secure HTTP/HTTPS byte transport with zero extra crates:
/// - Loopback `http://` uses direct Tokio `TcpStream` (strict framing, bounded reads, no redirects).
/// - `https://` (and non-loopback local LAN `http://` when `allow_insecure_http == true`) uses
///   `/usr/bin/curl` with `-K -` stdin config, `0600` temp files, and zero secrets in argv.
pub async fn http_request_bytes(
    method: &str,
    url: &ParsedHttpUrl,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    allow_insecure_http: bool,
    max_response_bytes: usize,
    timeout: Duration,
) -> Result<HttpResponse, S3StorageError> {
    let valid_method = validate_http_method_and_headers(method, headers)?;
    if url.scheme == "http" {
        if !allow_insecure_http {
            return Err(S3StorageError::InsecureHttp(
                "insecure HTTP request blocked".into(),
            ));
        }
        if is_loopback_host(&url.hostname) {
            return http_request_loopback(
                &valid_method,
                url,
                headers,
                body,
                max_response_bytes,
                timeout,
            )
            .await;
        }
    }
    http_request_via_curl(
        &valid_method,
        url,
        headers,
        body,
        allow_insecure_http,
        max_response_bytes,
        timeout,
    )
    .await
}

/// Verifies DNS-resolved IPs for non-literal hostnames against SSRF rules.
async fn verify_resolved_host(
    url: &ParsedHttpUrl,
    allow_insecure_local: bool,
) -> Result<(), S3StorageError> {
    if is_ip_literal_hostname(&url.hostname) {
        return Ok(());
    }
    let addrs = tokio::net::lookup_host((url.bare_host(), url.effective_port()))
        .await
        .map_err(|_| S3StorageError::NetworkError("DNS resolution failed".into()))?;
    let mut resolved_any = false;
    for addr in addrs {
        resolved_any = true;
        let ip_str = addr.ip().to_string();
        match classify_ip_address(&ip_str) {
            None | Some(HostClass::Metadata) => {
                return Err(S3StorageError::MetadataBlocked(
                    "hostname resolved to cloud metadata or link-local address".into(),
                ));
            }
            Some(HostClass::Local) if !allow_insecure_local => {
                return Err(S3StorageError::PrivateAddressBlocked(
                    "hostname resolved to private or loopback address".into(),
                ));
            }
            Some(HostClass::Public) if url.scheme == "http" => {
                return Err(S3StorageError::InsecureHttp(
                    "public host must use HTTPS".into(),
                ));
            }
            _ => {}
        }
    }
    if !resolved_any {
        return Err(S3StorageError::NetworkError("DNS returned no addresses".into()));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// S3 XML Error Classification & UserS3Client
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum S3Op {
    Put,
    Get,
    Delete,
}

fn extract_xml_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let rest = &xml[start..];
    let end = rest.find(&close)?;
    if end > 256 {
        return None;
    }
    let inner = rest[..end].trim();
    if inner.contains('<') {
        return None;
    }
    Some(inner)
}

fn classify_s3_http_failure(
    status: u16,
    body: &[u8],
    headers: &[(String, String)],
    op: S3Op,
) -> S3StorageError {
    if (300..400).contains(&status) {
        let has_region = headers.iter().any(|(k, _)| k == "x-amz-bucket-region");
        if has_region {
            return S3StorageError::WrongRegion(
                "bucket region mismatch reported by server".into(),
            );
        }
        return S3StorageError::RedirectBlocked(
            "server returned redirect (blocked by security policy)".into(),
        );
    }

    let xml = String::from_utf8_lossy(&body[..body.len().min(MAX_ERROR_BODY_BYTES)]);
    let xml_code = extract_xml_tag(&xml, "Code").unwrap_or("");
    let xml_msg = extract_xml_tag(&xml, "Message").unwrap_or("");
    let xml_msg_lower = xml_msg.to_ascii_lowercase();

    if matches!(
        xml_code,
        "SignatureDoesNotMatch" | "InvalidAccessKeyId" | "InvalidToken"
    ) {
        return S3StorageError::SignatureError(
            "S3 request signature or access key rejected".into(),
        );
    }
    if xml_code == "RequestTimeTooSkewed" {
        return S3StorageError::ClockSkew("clock skew between daemon and S3 server".into());
    }
    if matches!(
        xml_code,
        "AuthorizationHeaderMalformed"
            | "AuthorizationQueryParametersError"
            | "IllegalLocationConstraintException"
            | "InvalidRegion"
    ) || (xml_code == "PermanentRedirect" && xml_msg_lower.contains("region"))
        || xml_msg_lower.contains("expecting ")
    {
        return S3StorageError::WrongRegion("S3 region does not match bucket".into());
    }
    if xml_code == "PermanentRedirect"
        || xml_msg_lower.contains("path-style")
        || xml_msg_lower.contains("path style")
        || xml_msg_lower.contains("addressing")
    {
        return S3StorageError::PathStyleRequired(
            "S3 addressing style mismatch (check forcePathStyle)".into(),
        );
    }
    if xml_code == "NoSuchBucket" {
        return S3StorageError::BucketNotFound("S3 bucket does not exist".into());
    }
    if xml_code == "NoSuchKey" {
        return S3StorageError::NotFound;
    }
    if xml_code == "AccessDenied" || status == 403 {
        let msg = match op {
            S3Op::Put => "S3 PutObject access denied",
            S3Op::Get => "S3 GetObject access denied",
            S3Op::Delete => "S3 DeleteObject access denied",
        };
        return S3StorageError::AccessDenied(msg.into());
    }
    if status == 404 {
        return match op {
            S3Op::Get => S3StorageError::NotFound,
            S3Op::Put | S3Op::Delete => {
                S3StorageError::BucketNotFound("S3 bucket not found or path-style mismatch".into())
            }
        };
    }
    if status == 400 {
        return S3StorageError::PathStyleRequired(
            "S3 rejected request (check region, bucket, or forcePathStyle)".into(),
        );
    }
    if status == 429 || status >= 500 {
        return S3StorageError::ServerError {
            status,
            message: format!("transient S3 error (HTTP {status})"),
            retryable: true,
        };
    }
    S3StorageError::ServerError {
        status,
        message: format!("S3 request failed (HTTP {status})"),
        retryable: false,
    }
}

/// AWS SigV4 S3 client for user-managed Bosun encrypted blob storage (§3.6.1).
pub struct UserS3Client {
    config: UserS3StorageConfig,
    limiter: Arc<Semaphore>,
    retry_base_ms: u64,
}

impl UserS3Client {
    pub fn new(config: UserS3StorageConfig) -> Result<Self, S3StorageError> {
        let raw = serde_json::to_value(&config)
            .map_err(|e| S3StorageError::InvalidConfig(e.to_string()))?;
        let validated = parse_user_s3_storage_config(&raw, false)?;
        Ok(Self {
            config: validated,
            limiter: Arc::new(Semaphore::new(DEFAULT_MAX_CONCURRENCY)),
            retry_base_ms: DEFAULT_RETRY_BASE_MS,
        })
    }

    pub fn config(&self) -> &UserS3StorageConfig {
        &self.config
    }

    pub fn object_key(&self, file_key: &str, blob: &str) -> Result<String, S3StorageError> {
        s3_object_key(&self.config.prefix, file_key, blob)
    }

    /// Encrypts plaintext with BSB0 (`seal_blob`), uploads ciphertext via SigV4 PUT,
    /// and returns `BlobReference` with `storage_id: Some(config.storage_id)`.
    pub async fn upload_blob(
        &self,
        plaintext: &[u8],
        timeout: Duration,
    ) -> Result<BlobReference, S3StorageError> {
        let (mut reference, ciphertext) = seal_blob(plaintext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;
        let key = self.object_key(&reference.file_key, &reference.blob)?;
        self.put_ciphertext(&key, &ciphertext, timeout).await?;
        reference.storage_id = Some(self.config.storage_id.clone());
        Ok(reference)
    }

    /// Uploads a previously sealed BSB0 ciphertext after verifying integrity locally.
    pub async fn upload_sealed_blob(
        &self,
        reference: &BlobReference,
        ciphertext: &[u8],
        timeout: Duration,
    ) -> Result<BlobReference, S3StorageError> {
        let mut pt = open_blob(reference, ciphertext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;
        pt.fill(0);
        let key = self.object_key(&reference.file_key, &reference.blob)?;
        self.put_ciphertext(&key, ciphertext, timeout).await?;
        let mut out = reference.clone();
        out.storage_id = Some(self.config.storage_id.clone());
        Ok(out)
    }

    /// Downloads ciphertext via SigV4 GET with strict `expected_bytes` cap and verifies via `open_blob`.
    pub async fn download_blob(
        &self,
        reference: &BlobReference,
        timeout: Duration,
    ) -> Result<Vec<u8>, S3StorageError> {
        if !is_blob_id(&reference.blob) || !is_blob_id(&reference.file_key) {
            return Err(S3StorageError::IntegrityFailed(
                "invalid blob reference".into(),
            ));
        }
        let size = usize::try_from(reference.size)
            .map_err(|_| S3StorageError::IntegrityFailed("blob size overflow".into()))?;
        let expected_bytes = blob_ciphertext_bytes(size)
            .map_err(|e| S3StorageError::SizeExceeded(e.to_string()))?;
        let key = self.object_key(&reference.file_key, &reference.blob)?;
        let ciphertext = self.get_ciphertext(&key, expected_bytes, timeout).await?;
        open_blob(reference, &ciphertext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))
    }

    pub async fn put_ciphertext(
        &self,
        object_key: &str,
        ciphertext: &[u8],
        timeout: Duration,
    ) -> Result<(), S3StorageError> {
        let _permit = self
            .limiter
            .acquire()
            .await
            .map_err(|_| S3StorageError::StorageUnavailable("limiter closed".into()))?;
        let url = resolve_s3_object_url(&self.config, object_key)?;
        let deadline = Instant::now() + timeout;

        for attempt in 0..=DEFAULT_MAX_RETRIES {
            let now_inst = Instant::now();
            if now_inst >= deadline {
                return Err(S3StorageError::Timeout("S3 PUT timed out".into()));
            }
            let remaining = deadline - now_inst;
            let res = async {
                verify_resolved_host(&url, self.config.allow_insecure_local).await?;
                let mut headers = sign_s3_request(
                    "PUT",
                    &url,
                    &self.config.region,
                    &self.config.access_key_id,
                    &self.config.secret_access_key,
                    ciphertext,
                    Utc::now(),
                );
                headers.push((
                    "content-type".to_owned(),
                    BETTER_UPLOAD_CONTENT_TYPE.to_owned(),
                ));
                let resp = http_request_bytes(
                    "PUT",
                    &url,
                    &headers,
                    Some(ciphertext),
                    self.config.allow_insecure_local,
                    MAX_ERROR_BODY_BYTES,
                    remaining,
                )
                .await?;
                if (200..300).contains(&resp.status) {
                    return Ok(());
                }
                Err(classify_s3_http_failure(
                    resp.status,
                    &resp.body,
                    &resp.headers,
                    S3Op::Put,
                ))
            }
            .await;

            match res {
                Ok(()) => return Ok(()),
                Err(err) if err.is_retryable() && attempt < DEFAULT_MAX_RETRIES => {
                    let backoff = Duration::from_millis(self.retry_base_ms << attempt);
                    if Instant::now() + backoff >= deadline {
                        return Err(err);
                    }
                    tokio::time::sleep(backoff).await;
                }
                Err(err) => return Err(err),
            }
        }
        Err(S3StorageError::NetworkError("S3 PUT retries exhausted".into()))
    }

    pub async fn get_ciphertext(
        &self,
        object_key: &str,
        expected_bytes: usize,
        timeout: Duration,
    ) -> Result<Vec<u8>, S3StorageError> {
        if expected_bytes == 0 {
            return Err(S3StorageError::IntegrityFailed(
                "invalid expected byte length".into(),
            ));
        }
        let _permit = self
            .limiter
            .acquire()
            .await
            .map_err(|_| S3StorageError::StorageUnavailable("limiter closed".into()))?;
        let url = resolve_s3_object_url(&self.config, object_key)?;
        let deadline = Instant::now() + timeout;

        for attempt in 0..=DEFAULT_MAX_RETRIES {
            let now_inst = Instant::now();
            if now_inst >= deadline {
                return Err(S3StorageError::Timeout("S3 GET timed out".into()));
            }
            let remaining = deadline - now_inst;
            let res = async {
                verify_resolved_host(&url, self.config.allow_insecure_local).await?;
                let headers = sign_s3_request(
                    "GET",
                    &url,
                    &self.config.region,
                    &self.config.access_key_id,
                    &self.config.secret_access_key,
                    &[],
                    Utc::now(),
                );
                let resp = http_request_bytes(
                    "GET",
                    &url,
                    &headers,
                    None,
                    self.config.allow_insecure_local,
                    expected_bytes,
                    remaining,
                )
                .await?;
                if !(200..300).contains(&resp.status) {
                    return Err(classify_s3_http_failure(
                        resp.status,
                        &resp.body,
                        &resp.headers,
                        S3Op::Get,
                    ));
                }
                if let Some(cl) = resp.header("content-length") {
                    if cl != expected_bytes.to_string() {
                        return Err(S3StorageError::SizeExceeded(
                            "S3 object Content-Length mismatch".into(),
                        ));
                    }
                }
                if resp.body.len() > expected_bytes {
                    return Err(S3StorageError::SizeExceeded(
                        "S3 object exceeded expected length".into(),
                    ));
                }
                if resp.body.len() != expected_bytes {
                    return Err(S3StorageError::IntegrityFailed(
                        "S3 object truncated".into(),
                    ));
                }
                Ok(resp.body)
            }
            .await;

            match res {
                Ok(bytes) => return Ok(bytes),
                Err(err) if err.is_retryable() && attempt < DEFAULT_MAX_RETRIES => {
                    let backoff = Duration::from_millis(self.retry_base_ms << attempt);
                    if Instant::now() + backoff >= deadline {
                        return Err(err);
                    }
                    tokio::time::sleep(backoff).await;
                }
                Err(err) => return Err(err),
            }
        }
        Err(S3StorageError::NetworkError("S3 GET retries exhausted".into()))
    }

    /// Idempotent SigV4 DELETE. Treats HTTP 200, 204, and 404 with XML `<Code>NoSuchKey</Code>` as `Ok(())`.
    pub async fn delete_object(
        &self,
        object_key: &str,
        timeout: Duration,
    ) -> Result<(), S3StorageError> {
        let _permit = self
            .limiter
            .acquire()
            .await
            .map_err(|_| S3StorageError::StorageUnavailable("limiter closed".into()))?;
        let url = resolve_s3_object_url(&self.config, object_key)?;
        verify_resolved_host(&url, self.config.allow_insecure_local).await?;
        let headers = sign_s3_request(
            "DELETE",
            &url,
            &self.config.region,
            &self.config.access_key_id,
            &self.config.secret_access_key,
            &[],
            Utc::now(),
        );
        let resp = http_request_bytes(
            "DELETE",
            &url,
            &headers,
            None,
            self.config.allow_insecure_local,
            MAX_ERROR_BODY_BYTES,
            timeout,
        )
        .await?;
        if (200..300).contains(&resp.status) {
            return Ok(());
        }
        if resp.status == 404 {
            let xml = String::from_utf8_lossy(&resp.body);
            if extract_xml_tag(&xml, "Code") == Some("NoSuchKey") {
                return Ok(());
            }
        }
        Err(classify_s3_http_failure(
            resp.status,
            &resp.body,
            &resp.headers,
            S3Op::Delete,
        ))
    }
}

// ---------------------------------------------------------------------------
// Server-Managed S3 via Better Upload API (`packages/crypto/src/better-upload-client.ts`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedDeviceHttpAuth {
    pub v: u8,
    pub account: String,
    pub device: String,
    pub ts: i64,
    pub nonce: String,
    pub sig: String,
}

/// Domain-separated canonical digest for stateless Ed25519 device HTTP auth (`Bosun-Device`).
pub fn http_device_auth_digest(
    account: &str,
    device: &str,
    method: &str,
    path: &str,
    origin: &str,
    ts_ms: i64,
    nonce: &str,
    body_sha256: &str,
) -> Result<[u8; 32], S3StorageError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct DigestInput<'a> {
        v: u8,
        t: &'static str,
        origin: &'a str,
        method: String,
        path: &'a str,
        account: &'a str,
        device: &'a str,
        ts: i64,
        nonce: &'a str,
        body_sha256: &'a str,
    }
    let jcs = canonical_bytes(&DigestInput {
        v: 0,
        t: "http_device_auth",
        origin,
        method: method.to_ascii_uppercase(),
        path,
        account,
        device,
        ts: ts_ms,
        nonce,
        body_sha256,
    })
    .map_err(|e| S3StorageError::InvalidConfig(e.to_string()))?;
    Ok(sha256_parts(&[&jcs]))
}

/// Produces the exact `Bosun-Device <b64u(JSON)>` Authorization header matching
/// `packages/crypto/src/better-upload-client.ts:createDeviceHttpAuthHeader`.
#[allow(clippy::too_many_arguments)]
pub fn create_device_http_auth_header(
    account: &str,
    device: &str,
    signing_key_seed: &[u8; 32],
    method: &str,
    path: &str,
    origin: &str,
    body: &[u8],
    ts_ms: i64,
    nonce: Option<&str>,
) -> Result<String, S3StorageError> {
    if ts_ms < 0 || (ts_ms as u64) > MAX_SAFE_INTEGER {
        return Err(S3StorageError::InvalidConfig("invalid timestamp".into()));
    }
    let nonce_str = match nonce {
        Some(n) => n.to_owned(),
        None => b64u(&random_bytes::<24>()),
    };
    let body_sha256 = b64u(&sha256_parts(&[body]));
    let digest = http_device_auth_digest(
        account,
        device,
        method,
        path,
        origin,
        ts_ms,
        &nonce_str,
        &body_sha256,
    )?;
    let sig_bytes = ed25519_sign(signing_key_seed, &digest);
    let payload = ParsedDeviceHttpAuth {
        v: 0,
        account: account.to_owned(),
        device: device.to_owned(),
        ts: ts_ms,
        nonce: nonce_str,
        sig: b64u(&sig_bytes),
    };
    let json = serde_json::to_vec(&payload)
        .map_err(|e| S3StorageError::InvalidConfig(e.to_string()))?;
    Ok(format!("{DEVICE_AUTH_PREFIX}{}", b64u(&json)))
}

/// Parses and validates a `Bosun-Device <token>` Authorization header.
pub fn parse_device_http_auth_header(header: &str) -> Option<ParsedDeviceHttpAuth> {
    if !header.starts_with(DEVICE_AUTH_PREFIX) || header.len() > MAX_DEVICE_AUTH_HEADER_LEN {
        return None;
    }
    let token = &header[DEVICE_AUTH_PREFIX.len()..];
    if token.is_empty() {
        return None;
    }
    let bytes = from_b64u(token).ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    let obj = val.as_object()?;
    if obj.len() != 6 {
        return None;
    }
    let parsed: ParsedDeviceHttpAuth = serde_json::from_value(val).ok()?;
    if parsed.v != 0
        || !is_account_id(&parsed.account)
        || !is_device_id(&parsed.device)
        || parsed.ts < 0
        || (parsed.ts as u64) > MAX_SAFE_INTEGER
        || parsed.nonce.len() < 16
        || parsed.nonce.len() > 64
        || !parsed
            .nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || parsed.sig.len() != 86
        || from_b64u_fixed::<64>(&parsed.sig).is_err()
    {
        return None;
    }
    Some(parsed)
}

/// Validates a presigned S3 upload/download target URL returned by the Better Upload server.
pub fn validate_better_upload_target_url(
    raw_url: &str,
    allow_insecure_loopback: bool,
) -> Result<ParsedHttpUrl, S3StorageError> {
    let url = parse_http_url(raw_url, true)?;
    let bare = url.bare_host().to_ascii_lowercase();
    if classify_hostname(&url.hostname) == HostClass::Metadata
        || classify_ip_address(&bare) == Some(HostClass::Metadata)
    {
        return Err(S3StorageError::MetadataBlocked(
            "presigned target points to cloud metadata or link-local address".into(),
        ));
    }
    if url.scheme == "https" {
        return Ok(url);
    }
    if url.scheme == "http" && allow_insecure_loopback && is_loopback_host(&url.hostname) {
        return Ok(url);
    }
    Err(S3StorageError::InsecureHttp(
        "presigned target requires HTTPS".into(),
    ))
}

/// Keeps only the strict Better Upload presigned PUT header allowlist and blocks header injection.
pub fn filter_safe_presigned_headers(raw: Option<&Value>) -> Vec<(String, String)> {
    let Some(obj) = raw.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (k, v) in obj {
        let lower = k.to_ascii_lowercase();
        if !SAFE_PRESIGNED_PUT_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        let Some(val) = v.as_str() else {
            continue;
        };
        if val.is_empty()
            || val.len() > 2048
            || val.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0)
        {
            continue;
        }
        out.push((lower, val.to_owned()));
    }
    out
}

fn classify_better_upload_http_error(status: u16, body: &[u8]) -> S3StorageError {
    if let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(body) {
        let code = obj
            .get("code")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                let err = obj.get("error")?.as_object()?;
                let err_type = err.get("type").and_then(Value::as_str).unwrap_or("unavailable");
                let err_msg = err.get("message").and_then(Value::as_str).unwrap_or(err_type);
                if err_type == "rejected"
                    && !err_msg.is_empty()
                    && err_msg
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                {
                    Some(err_msg.to_owned())
                } else {
                    Some(err_type.to_owned())
                }
            });
        if let Some(code) = code {
            return match code.as_str() {
                "quota" => S3StorageError::Quota,
                "not_found" => S3StorageError::NotFound,
                "storage_unavailable" | "disabled" | "unsupported" => {
                    S3StorageError::StorageUnavailable(code)
                }
                "unauthorized" | "forbidden" => S3StorageError::AccessDenied(code),
                _ => S3StorageError::ServerError {
                    status,
                    message: code,
                    retryable: status == 429 || status >= 500,
                },
            };
        }
    }
    match status {
        404 | 410 => S3StorageError::NotFound,
        403 => S3StorageError::AccessDenied("forbidden".into()),
        _ => S3StorageError::ServerError {
            status,
            message: format!("Better Upload request failed (HTTP {status})"),
            retryable: status == 429 || status >= 500,
        },
    }
}

/// Low-level Better Upload flow shared by `BetterUploadClient` and WebSocket `blob_put_ticket`
/// (`Authorization: Bosun-Ticket <ticket>` or `Authorization: Bosun-Device <token>`).
#[allow(clippy::too_many_arguments)]
async fn run_better_upload_presign_and_put(
    endpoint_url: &ParsedHttpUrl,
    auth_header: &str,
    payload_bytes: &[u8],
    ciphertext: &[u8],
    scoped: bool,
    allow_insecure_loopback: bool,
    timeout: Duration,
) -> Result<(), S3StorageError> {
    let deadline = Instant::now() + timeout;
    let remaining = || -> Result<Duration, S3StorageError> {
        let now = Instant::now();
        if now >= deadline {
            Err(S3StorageError::Timeout("Better Upload timed out".into()))
        } else {
            Ok(deadline - now)
        }
    };

    let presign_headers = vec![
        ("Content-Type".to_owned(), "application/json".to_owned()),
        ("Authorization".to_owned(), auth_header.to_owned()),
    ];
    let presign_resp = http_request_bytes(
        "POST",
        endpoint_url,
        &presign_headers,
        Some(payload_bytes),
        allow_insecure_loopback && is_loopback_host(&endpoint_url.hostname),
        MAX_CONTROL_RESPONSE_BYTES,
        remaining()?,
    )
    .await?;

    if !(200..300).contains(&presign_resp.status) {
        return Err(refused_upload("presign", presign_resp.status, scoped,
            classify_better_upload_http_error(presign_resp.status, &presign_resp.body)));
    }

    // Older account servers return their generic landing response when blob storage is disabled.
    if presign_resp.body == b"bosun-relay\n" {
        return Err(S3StorageError::StorageUnavailable(
            "the account has not enabled attachment storage".into(),
        ));
    }

    let presign_json: Value = serde_json::from_slice(&presign_resp.body).map_err(|_| {
        S3StorageError::ServerError {
            status: 502,
            message: "malformed upload presign JSON".into(),
            retryable: false,
        }
    })?;
    let files = presign_json
        .get("files")
        .and_then(Value::as_array)
        .filter(|arr| arr.len() == 1)
        .ok_or_else(|| S3StorageError::ServerError {
            status: 502,
            message: "malformed upload presign response".into(),
            retryable: false,
        })?;
    let entry = files[0]
        .as_object()
        .ok_or_else(|| S3StorageError::ServerError {
            status: 502,
            message: "malformed upload file entry".into(),
            retryable: false,
        })?;

    if entry.get("skip").and_then(Value::as_str) == Some("completed") {
        return Ok(());
    }

    let signed_url_raw = entry
        .get("signedUrl")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| S3StorageError::ServerError {
            status: 502,
            message: "missing signedUrl in presign response".into(),
            retryable: false,
        })?;
    let signed_url = validate_better_upload_target_url(signed_url_raw, allow_insecure_loopback)?;
    let mut put_headers = vec![(
        "Content-Type".to_owned(),
        BETTER_UPLOAD_CONTENT_TYPE.to_owned(),
    )];
    put_headers.extend(filter_safe_presigned_headers(entry.get("headers")));

    let put_resp = http_request_bytes(
        "PUT",
        &signed_url,
        &put_headers,
        Some(ciphertext),
        allow_insecure_loopback && is_loopback_host(&signed_url.hostname),
        MAX_ERROR_BODY_BYTES,
        remaining()?,
    )
    .await?;

    if !(200..300).contains(&put_resp.status) {
        return Err(refused_upload("put", put_resp.status, scoped, if put_resp.status == 403 {
            S3StorageError::AccessDenied("presigned S3 upload forbidden".into())
        } else {
            S3StorageError::ServerError {
                status: put_resp.status,
                message: format!("direct S3 PUT failed (HTTP {})", put_resp.status),
                retryable: put_resp.status == 429 || put_resp.status >= 500,
            }
        }));
    }
    Ok(())
}

/// Without a session the machine does not know whether the account takes files that name their thread. It then
/// names one, and the service refuses the request itself, not the access.
fn is_refused_scope(err: &S3StorageError) -> bool {
    matches!(err, S3StorageError::ServerError { status: 400, message, .. } if message == "invalid")
}

/// Logs the step of an upload that was refused. Never the signed address, a header, or what the storage wrote.
fn refused_upload(stage: &str, http: u16, scoped: bool, err: S3StorageError) -> S3StorageError {
    // The account service answers with a code of its own, which `classify_better_upload_http_error` checked.
    let reason = match &err {
        S3StorageError::ServerError { message, .. } if is_reason(message) => message.as_str(),
        _ => err.code(),
    };
    tracing::warn!(stage, http, reason, scoped, "attachment upload rejected");
    err
}

fn is_reason(text: &str) -> bool {
    (1..=40).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

fn build_better_upload_presign_body(
    route: &str,
    blob: &str,
    ciphertext_len: usize,
    thread: Option<&str>,
) -> Result<Vec<u8>, S3StorageError> {
    let mut metadata = serde_json::Map::new();
    if let Some(t) = thread.filter(|t| !t.is_empty()) {
        metadata.insert("thread".to_owned(), Value::String(t.to_owned()));
    }
    metadata.insert("blob".to_owned(), Value::String(blob.to_owned()));
    let payload = json!({
        "route": route,
        "files": [{
            "name": blob,
            "size": ciphertext_len,
            "type": BETTER_UPLOAD_CONTENT_TYPE,
        }],
        "metadata": Value::Object(metadata),
    });
    serde_json::to_vec(&payload).map_err(|e| S3StorageError::InvalidConfig(e.to_string()))
}

/// Speaks the WebSocket `blob_put_ticket` Better Upload flow (`Authorization: Bosun-Ticket <ticket>`
/// to `POST <better_upload_url>`, then direct `PUT` to `signedUrl`).
#[allow(clippy::too_many_arguments)]
pub async fn execute_better_upload_ticket(
    better_upload_url: &str,
    route: &str,
    ticket: &str,
    blob: &str,
    ciphertext: &[u8],
    thread: Option<&str>,
    allow_insecure_loopback: bool,
    timeout: Duration,
) -> Result<(), S3StorageError> {
    if !is_blob_id(blob) {
        return Err(S3StorageError::InvalidConfig("invalid blob id".into()));
    }
    if ticket.is_empty() || ticket.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return Err(S3StorageError::InvalidConfig("invalid upload ticket".into()));
    }
    let resolved_route = if route == BETTER_UPLOAD_ATTACHMENTS_ROUTE {
        BETTER_UPLOAD_ATTACHMENTS_ROUTE
    } else {
        BETTER_UPLOAD_ROUTE
    };
    let endpoint_url = validate_better_upload_target_url(better_upload_url, allow_insecure_loopback)?;
    let body_bytes = build_better_upload_presign_body(resolved_route, blob, ciphertext.len(), thread)?;
    let auth_header = format!("Bosun-Ticket {ticket}");
    run_better_upload_presign_and_put(
        &endpoint_url,
        &auth_header,
        &body_bytes,
        ciphertext,
        thread.is_some(),
        allow_insecure_loopback,
        timeout,
    )
    .await
}

/// Configuration for `BetterUploadClient` (server-managed S3 via stateless `Bosun-Device` auth).
#[derive(Clone)]
pub struct BetterUploadConfig {
    pub origin: String,
    pub account: String,
    pub device: String,
    pub signing_key_seed: [u8; 32],
    pub allow_insecure_loopback: bool,
}

impl fmt::Debug for BetterUploadConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BetterUploadConfig")
            .field("origin", &self.origin)
            .field("account", &self.account)
            .field("device", &self.device)
            .field("signing_key_seed", &"[REDACTED]")
            .field("allow_insecure_loopback", &self.allow_insecure_loopback)
            .finish()
    }
}

/// Stateless HTTP E2EE attachment/blob client speaking directly to the server's Better Upload
/// endpoints (`/v0/upload`, `/v0/upload/commit`, `/v0/upload/download`).
pub struct BetterUploadClient {
    origin_url: ParsedHttpUrl,
    origin: String,
    account: String,
    device: String,
    signing_key_seed: [u8; 32],
    allow_insecure_loopback: bool,
    route: String,
}

impl BetterUploadClient {
    pub fn new(config: BetterUploadConfig) -> Result<Self, S3StorageError> {
        let parsed = parse_http_url(&config.origin, false)?;
        if parsed.origin() != config.origin || parsed.path != "/" {
            return Err(S3StorageError::InvalidEndpoint(
                "Better Upload origin must be a bare origin without path".into(),
            ));
        }
        if classify_hostname(&parsed.hostname) == HostClass::Metadata {
            return Err(S3StorageError::MetadataBlocked(
                "Better Upload origin cannot point to metadata address".into(),
            ));
        }
        if parsed.scheme != "https"
            && !(parsed.scheme == "http"
                && config.allow_insecure_loopback
                && is_loopback_host(&parsed.hostname))
        {
            return Err(S3StorageError::InsecureHttp(
                "Better Upload origin requires HTTPS".into(),
            ));
        }
        if !is_account_id(&config.account) || !is_device_id(&config.device) {
            return Err(S3StorageError::InvalidConfig(
                "invalid account or device id for Better Upload".into(),
            ));
        }
        Ok(Self {
            origin: parsed.origin(),
            origin_url: parsed,
            account: config.account,
            device: config.device,
            signing_key_seed: config.signing_key_seed,
            allow_insecure_loopback: config.allow_insecure_loopback,
            route: BETTER_UPLOAD_ROUTE.to_owned(),
        })
    }

    pub fn with_route(mut self, route: &str) -> Self {
        self.route = if route == BETTER_UPLOAD_ATTACHMENTS_ROUTE {
            BETTER_UPLOAD_ATTACHMENTS_ROUTE.to_owned()
        } else {
            BETTER_UPLOAD_ROUTE.to_owned()
        };
        self
    }

    fn endpoint_url(&self, path: &str) -> ParsedHttpUrl {
        ParsedHttpUrl {
            scheme: self.origin_url.scheme.clone(),
            hostname: self.origin_url.hostname.clone(),
            port: self.origin_url.port,
            path: path.to_owned(),
            query: None,
        }
    }

    /// Uploads an already-sealed BSB0 object (`POST /v0/upload` -> presigned `PUT` -> `POST /v0/upload/commit`).
    pub async fn upload_sealed(
        &self,
        reference: &BlobReference,
        ciphertext: &[u8],
        thread: Option<&str>,
        timeout: Duration,
    ) -> Result<BlobReference, S3StorageError> {
        let mut pt = open_blob(reference, ciphertext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;
        pt.fill(0);

        let deadline = Instant::now() + timeout;
        let remaining = || -> Result<Duration, S3StorageError> {
            let now = Instant::now();
            if now >= deadline {
                Err(S3StorageError::Timeout("Better Upload timed out".into()))
            } else {
                Ok(deadline - now)
            }
        };

        let body_bytes = build_better_upload_presign_body(
            &self.route,
            &reference.blob,
            ciphertext.len(),
            thread,
        )?;
        let auth_header = create_device_http_auth_header(
            &self.account,
            &self.device,
            &self.signing_key_seed,
            "POST",
            BETTER_UPLOAD_PATH,
            &self.origin,
            &body_bytes,
            Utc::now().timestamp_millis(),
            None,
        )?;

        run_better_upload_presign_and_put(
            &self.endpoint_url(BETTER_UPLOAD_PATH),
            &auth_header,
            &body_bytes,
            ciphertext,
            thread.is_some(),
            self.allow_insecure_loopback,
            remaining()?,
        )
        .await?;

        self.commit_blob(&reference.blob, thread, remaining()?).await?;
        Ok(reference.clone())
    }

    /// Seals plaintext locally with BSB0 and uploads via Better Upload.
    pub async fn upload_blob(
        &self,
        plaintext: &[u8],
        thread: Option<&str>,
        timeout: Duration,
    ) -> Result<BlobReference, S3StorageError> {
        let (reference, ciphertext) = seal_blob(plaintext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;
        self.upload_sealed(&reference, &ciphertext, thread, timeout)
            .await
    }

    /// Downloads exact-size ciphertext via `POST /v0/upload/download` + presigned `GET`.
    pub async fn download_ciphertext(
        &self,
        blob: &str,
        expected_bytes: usize,
        thread: Option<&str>,
        timeout: Duration,
    ) -> Result<Vec<u8>, S3StorageError> {
        if !is_blob_id(blob) || expected_bytes == 0 {
            return Err(S3StorageError::InvalidConfig(
                "invalid blob download parameters".into(),
            ));
        }

        let deadline = Instant::now() + timeout;
        let remaining = || -> Result<Duration, S3StorageError> {
            let now = Instant::now();
            if now >= deadline {
                Err(S3StorageError::Timeout(
                    "Better Upload download timed out".into(),
                ))
            } else {
                Ok(deadline - now)
            }
        };

        let mut req_map = serde_json::Map::new();
        req_map.insert("blob".to_owned(), Value::String(blob.to_owned()));
        if let Some(t) = thread.filter(|t| !t.is_empty()) {
            req_map.insert("thread".to_owned(), Value::String(t.to_owned()));
        }
        let body_bytes = serde_json::to_vec(&Value::Object(req_map))
            .map_err(|e| S3StorageError::InvalidConfig(e.to_string()))?;

        let now_ms = Utc::now().timestamp_millis();
        let auth_header = create_device_http_auth_header(
            &self.account,
            &self.device,
            &self.signing_key_seed,
            "POST",
            BETTER_UPLOAD_DOWNLOAD_PATH,
            &self.origin,
            &body_bytes,
            now_ms,
            None,
        )?;
        let ctrl_headers = vec![
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("Authorization".to_owned(), auth_header),
        ];

        let resp = http_request_bytes(
            "POST",
            &self.endpoint_url(BETTER_UPLOAD_DOWNLOAD_PATH),
            &ctrl_headers,
            Some(&body_bytes),
            self.allow_insecure_loopback && is_loopback_host(&self.origin_url.hostname),
            MAX_CONTROL_RESPONSE_BYTES,
            remaining()?,
        )
        .await?;
        if !(200..300).contains(&resp.status) {
            tracing::warn!(stage = "control", http = resp.status, scoped = thread.is_some(), "attachment download rejected");
            return Err(classify_better_upload_http_error(resp.status, &resp.body));
        }

        let json: Value = serde_json::from_slice(&resp.body).map_err(|_| {
            S3StorageError::ServerError {
                status: 502,
                message: "malformed download URL response".into(),
                retryable: false,
            }
        })?;
        let resp_blob = json.get("blob").and_then(Value::as_str);
        let raw_url = json.get("url").and_then(Value::as_str);
        let expires_at = json.get("expiresAt").and_then(Value::as_i64);
        let check_now = Utc::now().timestamp_millis();
        if resp_blob != Some(blob)
            || raw_url.is_none()
            || expires_at.is_none_or(|exp| exp <= check_now || (exp as u64) > MAX_SAFE_INTEGER)
        {
            return Err(S3StorageError::ServerError {
                status: 502,
                message: "malformed or expired download URL response".into(),
                retryable: false,
            });
        }

        let target_url =
            validate_better_upload_target_url(raw_url.unwrap(), self.allow_insecure_loopback)?;
        let get_resp = http_request_bytes(
            "GET",
            &target_url,
            &[],
            None,
            self.allow_insecure_loopback && is_loopback_host(&target_url.hostname),
            expected_bytes,
            remaining()?,
        )
        .await?;

        if !(200..300).contains(&get_resp.status) {
            tracing::warn!(stage = "object", http = get_resp.status, scoped = thread.is_some(), "attachment download rejected");
        }
        if get_resp.status == 404 || get_resp.status == 410 {
            return Err(S3StorageError::NotFound);
        }
        if !(200..300).contains(&get_resp.status) {
            return Err(S3StorageError::ServerError {
                status: get_resp.status,
                message: format!("blob download failed (HTTP {})", get_resp.status),
                retryable: get_resp.status == 429 || get_resp.status >= 500,
            });
        }
        if let Some(cl) = get_resp.header("content-length") {
            if cl != expected_bytes.to_string() {
                return Err(S3StorageError::SizeExceeded(
                    "blob Content-Length mismatch".into(),
                ));
            }
        }
        if get_resp.body.len() > expected_bytes {
            return Err(S3StorageError::SizeExceeded(
                "blob response exceeded expected size".into(),
            ));
        }
        if get_resp.body.len() != expected_bytes {
            return Err(S3StorageError::IntegrityFailed(
                "blob response truncated".into(),
            ));
        }
        Ok(get_resp.body)
    }

    /// Downloads via Better Upload and verifies + decrypts via `decrypt_blob_reference`.
    pub async fn download_blob(
        &self,
        reference: &BlobReference,
        thread: Option<&str>,
        timeout: Duration,
    ) -> Result<Vec<u8>, S3StorageError> {
        let expected_bytes = expected_ciphertext_bytes(reference)?;
        let ciphertext = self
            .download_ciphertext(&reference.blob, expected_bytes, thread, timeout)
            .await?;
        decrypt_blob_reference(reference, &ciphertext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))
    }

    async fn commit_blob(
        &self,
        blob: &str,
        thread: Option<&str>,
        timeout: Duration,
    ) -> Result<i64, S3StorageError> {
        let mut map = serde_json::Map::new();
        map.insert("blob".to_owned(), Value::String(blob.to_owned()));
        if let Some(t) = thread.filter(|t| !t.is_empty()) {
            map.insert("thread".to_owned(), Value::String(t.to_owned()));
        }
        let body_bytes = serde_json::to_vec(&Value::Object(map))
            .map_err(|e| S3StorageError::InvalidConfig(e.to_string()))?;
        let auth_header = create_device_http_auth_header(
            &self.account,
            &self.device,
            &self.signing_key_seed,
            "POST",
            BETTER_UPLOAD_COMMIT_PATH,
            &self.origin,
            &body_bytes,
            Utc::now().timestamp_millis(),
            None,
        )?;
        let headers = vec![
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("Authorization".to_owned(), auth_header),
        ];
        let resp = http_request_bytes(
            "POST",
            &self.endpoint_url(BETTER_UPLOAD_COMMIT_PATH),
            &headers,
            Some(&body_bytes),
            self.allow_insecure_loopback && is_loopback_host(&self.origin_url.hostname),
            MAX_CONTROL_RESPONSE_BYTES,
            timeout,
        )
        .await?;
        if !(200..300).contains(&resp.status) {
            return Err(refused_upload("commit", resp.status, thread.is_some(),
                classify_better_upload_http_error(resp.status, &resp.body)));
        }
        let json: Value = serde_json::from_slice(&resp.body).map_err(|_| {
            S3StorageError::ServerError {
                status: 502,
                message: "malformed commit response".into(),
                retryable: false,
            }
        })?;
        let resp_blob = json.get("blob").and_then(Value::as_str);
        let expires_at = json.get("expiresAt").and_then(Value::as_i64);
        match (resp_blob, expires_at) {
            (Some(b), Some(exp)) if b == blob => Ok(exp),
            _ => Err(S3StorageError::ServerError {
                status: 502,
                message: "malformed commit response".into(),
                retryable: false,
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// DaemonBlobBackend (Unified User S3 -> Better Upload -> Local Cache)
// ---------------------------------------------------------------------------

// Only retry an immutable read on a transient transport or service failure.
// The caller pins the account, blob and scope. Each try signs a fresh ticket
// request and shares the original deadline. No retry for access or integrity errors.
async fn retry_attachment_read<F, Fut>(timeout: Duration, mut read: F) -> Result<Vec<u8>, S3StorageError>
where
    F: FnMut(Duration) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<u8>, S3StorageError>>,
{
    let started = Instant::now();
    let first = read(timeout).await;
    let Err(err) = &first else { return first };
    let backoff = Duration::from_millis(250);
    if !err.is_retryable()
        || matches!(err, S3StorageError::ServerError { status: 429, .. })
        || timeout.saturating_sub(started.elapsed()) <= backoff
    {
        return first;
    }
    tracing::warn!(reason = err.code(), "retrying transient attachment read once");
    tokio::time::sleep(backoff).await;
    let remaining = timeout.saturating_sub(started.elapsed());
    if remaining.is_zero() {
        return first;
    }
    tokio::time::timeout(remaining, read(remaining)).await.unwrap_or(first)
}

fn expected_ciphertext_bytes(reference: &BlobReference) -> Result<usize, S3StorageError> {
    let size = usize::try_from(reference.size)
        .map_err(|_| S3StorageError::IntegrityFailed("blob size overflow".into()))?;
    if reference.nonce.is_some() {
        if size > MAX_BLOB_PLAINTEXT_BYTES {
            return Err(S3StorageError::SizeExceeded(
                "blob plaintext exceeds 64 MiB limit".into(),
            ));
        }
        size.checked_add(16)
            .ok_or_else(|| S3StorageError::SizeExceeded("blob ciphertext size overflow".into()))
    } else {
        blob_ciphertext_bytes(size).map_err(|e| S3StorageError::SizeExceeded(e.to_string()))
    }
}

fn store_local_ciphertext(
    store: &LocalEncryptedBlobStore,
    blob: &str,
    ciphertext: &[u8],
) -> Result<(), S3StorageError> {
    match store
        .reserve(blob, ciphertext.len())
        .map_err(|e| S3StorageError::StorageUnavailable(e.to_string()))?
    {
        BlobReservation::Exists => Ok(()),
        BlobReservation::Ticket { ticket, .. } => store
            .put_ciphertext(blob, &ticket, ciphertext)
            .map_err(|e| S3StorageError::StorageUnavailable(e.to_string())),
    }
}

/// Unified daemon attachment blob backend combining:
/// 1. User-managed S3 (`DaemonUserS3Storage`, active when `enabled == true`)
/// 2. Server-managed S3 via Better Upload (`BetterUploadConfig`)
/// 3. Local encrypted blob store (`LocalEncryptedBlobStore`) as fast local cache & fallback.
pub struct DaemonBlobBackend {
    pub user_s3: Arc<DaemonUserS3Storage>,
    pub local_blobs: Arc<LocalEncryptedBlobStore>,
    pub better_upload: RwLock<Option<BetterUploadConfig>>,
    timeout: Duration,
}

impl DaemonBlobBackend {
    pub fn new(
        user_s3: Arc<DaemonUserS3Storage>,
        local_blobs: Arc<LocalEncryptedBlobStore>,
        better_upload: Option<BetterUploadConfig>,
    ) -> Self {
        Self {
            user_s3,
            local_blobs,
            better_upload: RwLock::new(better_upload),
            timeout: DEFAULT_BACKEND_TIMEOUT,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn set_better_upload(&self, config: Option<BetterUploadConfig>) {
        *self.better_upload.write().unwrap() = config;
    }

    /// Stores an encrypted attachment on the local broker, even if the daemon is also paired remotely.
    pub(crate) fn store_local_attachment_blob(
        &self,
        plaintext: &[u8],
    ) -> Result<BlobReference, S3StorageError> {
        let (reference, ciphertext) = seal_blob(plaintext)
            .map_err(|err| S3StorageError::IntegrityFailed(err.to_string()))?;
        store_local_ciphertext(&self.local_blobs, &reference.blob, &ciphertext)?;
        Ok(reference)
    }

    /// Sends a file that so far is only on this machine to the storage of the account. False when this
    /// machine has no such file: it came from the account in the first place. `account` is the one the file
    /// belongs to. The machine may have changed to another since the caller looked.
    pub(crate) async fn publish_local_blob(
        &self,
        account: &str,
        thread: Option<&str>,
        reference: &BlobReference,
    ) -> Result<bool, S3StorageError> {
        // A file that is there and cannot be read now is not sent, so it keeps waiting.
        let ciphertext = self
            .local_blobs
            .get_ciphertext(&reference.blob)
            .map_err(|err| S3StorageError::Io(std::io::Error::other(err.to_string())))?;
        let Some(ciphertext) = ciphertext else {
            return Ok(false);
        };
        if let Some(storage) = reference.storage_id.as_deref() {
            // The message names this storage. When it is not set up any more, no device looks there.
            let Some(config) = self.user_s3.config_for_storage_id(storage) else { return Ok(false) };
            UserS3Client::new(config)?.upload_sealed_blob(reference, &ciphertext, self.timeout).await?;
            return Ok(true);
        }
        let storage = self.account_storage()?;
        if storage.account != account {
            return Err(S3StorageError::StorageUnavailable("the machine changed its account".into()));
        }
        storage.upload_sealed(reference, &ciphertext, thread, self.timeout).await?;
        Ok(true)
    }

    /// The account whose storage this machine writes to.
    pub(crate) fn storage_account(&self) -> Option<String> {
        self.better_upload.read().unwrap().as_ref().map(|config| config.account.clone())
    }

    /// Stores a part of a snapshot where every device of the account can read it.
    pub(crate) async fn store_snapshot_part(&self, thread: Option<&str>, plaintext: &[u8]) -> Result<BlobReference, S3StorageError> {
        let (reference, ciphertext) =
            seal_blob(plaintext).map_err(|err| S3StorageError::IntegrityFailed(err.to_string()))?;
        if let Some(config) = self.user_s3.active_upload_config() {
            return UserS3Client::new(config)?.upload_sealed_blob(&reference, &ciphertext, SNAPSHOT_TIMEOUT).await;
        }
        self.account_storage()?.upload_sealed(&reference, &ciphertext, thread, SNAPSHOT_TIMEOUT).await
    }

    pub(crate) async fn download_account_ciphertext(
        &self,
        thread: Option<&str>,
        blob: &str,
        bytes: usize,
    ) -> Result<Vec<u8>, S3StorageError> {
        self.account_storage()?.download_ciphertext(blob, bytes, thread, self.timeout).await
    }

    fn account_storage(&self) -> Result<BetterUploadClient, S3StorageError> {
        let config = self.better_upload.read().unwrap().clone();
        BetterUploadClient::new(config.ok_or_else(|| S3StorageError::StorageUnavailable("no account storage".into()))?)
    }

    /// Uploads an attachment blob following strict precedence:
    /// 1. Active User S3 (`enabled == true`) + best-effort local cache
    /// 2. Configured Better Upload + best-effort local cache
    /// 3. Local encrypted blob store fallback.
    pub async fn upload_attachment_blob(
        &self,
        thread: Option<&str>,
        plaintext: &[u8],
    ) -> Result<BlobReference, S3StorageError> {
        self.store_attachment_blob(thread, plaintext, false)
            .await
            .map(|(reference, _)| reference)
    }

    /// Keeps generated media on this machine when the storage does not take it, and then says why.
    pub(crate) async fn store_synced_tool_image(
        &self,
        thread: Option<&str>,
        plaintext: &[u8],
    ) -> Result<(BlobReference, Option<S3StorageError>), S3StorageError> {
        self.store_attachment_blob(thread, plaintext, true).await
    }

    async fn store_attachment_blob(
        &self,
        thread: Option<&str>,
        plaintext: &[u8],
        preserve_on_writer: bool,
    ) -> Result<(BlobReference, Option<S3StorageError>), S3StorageError> {
        let (mut reference, ciphertext) = seal_blob(plaintext)
            .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;

        if let Some(cfg) = self.user_s3.active_upload_config() {
            let storage_id = cfg.storage_id.clone();
            let sent = match UserS3Client::new(cfg) {
                Ok(client) => client.upload_sealed_blob(&reference, &ciphertext, self.timeout).await,
                Err(err) => Err(err),
            };
            return match sent {
                Ok(uploaded) => {
                    let _ = store_local_ciphertext(&self.local_blobs, &uploaded.blob, &ciphertext);
                    Ok((uploaded, None))
                }
                Err(err @ (S3StorageError::IntegrityFailed(_) | S3StorageError::SizeExceeded(_))) => Err(err),
                Err(err) if preserve_on_writer => {
                    tracing::warn!(code = err.code(), "keeping the generated image until the user's storage takes it");
                    store_local_ciphertext(&self.local_blobs, &reference.blob, &ciphertext)?;
                    // It waits for the storage the user chose, and goes to no other.
                    reference.storage_id = Some(storage_id);
                    Ok((reference, Some(err)))
                }
                Err(err) => Err(err),
            };
        }

        let mut refused = None;
        let bu_opt = self.better_upload.read().unwrap().clone();
        if let Some(bu_cfg) = bu_opt {
            let client = BetterUploadClient::new(bu_cfg)?;
            match client
                .upload_sealed(&reference, &ciphertext, thread, self.timeout)
                .await
            {
                Ok(uploaded) => {
                    let _ = store_local_ciphertext(&self.local_blobs, &uploaded.blob, &ciphertext);
                    return Ok((uploaded, None));
                }
                Err(err)
                    if preserve_on_writer
                        && (matches!(err, S3StorageError::StorageUnavailable(_) | S3StorageError::AccessDenied(_))
                            || is_refused_scope(&err)
                            || err.is_retryable()) =>
                {
                    tracing::warn!(code = err.code(), "keeping the generated image on its writer");
                    refused = Some(err);
                }
                Err(err) => return Err(err),
            }
        }

        store_local_ciphertext(&self.local_blobs, &reference.blob, &ciphertext)?;
        Ok((reference, refused))
    }

    /// Downloads an attachment blob with local cache fast-path and cross-device remote lookup:
    /// 1. Local cache hit (`local_blobs.get_ciphertext`)
    /// 2. If `storage_id` is `Some(sid)`: User S3 lookup by `storage_id` (even if paused) -> caches locally
    /// 3. If `storage_id` is `None` and Better Upload is configured: Better Upload download -> caches locally
    /// 4. Otherwise `S3StorageError::NotFound`.
    pub async fn download_attachment_blob(
        &self,
        thread: Option<&str>,
        reference: &BlobReference,
    ) -> Result<Vec<u8>, S3StorageError> {
        if !is_blob_id(&reference.blob) {
            return Err(S3StorageError::IntegrityFailed(
                "invalid blob id".into(),
            ));
        }

        // 1. Fast-path local cache hit
        if let Ok(Some(ct)) = self.local_blobs.get_ciphertext(&reference.blob) {
            if let Ok(plaintext) = decrypt_blob_reference(reference, &ct) {
                return Ok(plaintext);
            }
        }

        // 2. User S3 by storageId (even when enabled == false)
        if let Some(sid) = reference.storage_id.as_deref() {
            let Some(cfg) = self.user_s3.config_for_storage_id(sid) else {
                return Err(S3StorageError::NotFound);
            };
            let client = UserS3Client::new(cfg)?;
            let expected_bytes = expected_ciphertext_bytes(reference)?;
            let key = client.object_key(&reference.file_key, &reference.blob)?;
            let ciphertext = client
                .get_ciphertext(&key, expected_bytes, self.timeout)
                .await?;
            let plaintext = decrypt_blob_reference(reference, &ciphertext)
                .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;
            let _ = store_local_ciphertext(&self.local_blobs, &reference.blob, &ciphertext);
            return Ok(plaintext);
        }

        // 3. Server-managed Better Upload (when storage_id is None)
        let bu_opt = self.better_upload.read().unwrap().clone();
        if let Some(bu_cfg) = bu_opt {
            let client = BetterUploadClient::new(bu_cfg)?;
            let expected_bytes = expected_ciphertext_bytes(reference)?;
            let ciphertext = retry_attachment_read(self.timeout, |remaining| {
                client.download_ciphertext(&reference.blob, expected_bytes, thread, remaining)
            }).await?;
            let plaintext = decrypt_blob_reference(reference, &ciphertext)
                .map_err(|e| S3StorageError::IntegrityFailed(e.to_string()))?;
            let _ = store_local_ciphertext(&self.local_blobs, &reference.blob, &ciphertext);
            return Ok(plaintext);
        }

        Err(S3StorageError::NotFound)
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn attachment_retry_is_bounded_and_fail_closed() {
        use std::future::ready;
        let budget = Duration::from_secs(3);
        let mut calls = 0;
        let bytes = retry_attachment_read(budget, |remaining| {
            calls += 1;
            if calls == 1 {
                ready(Err(S3StorageError::NetworkError("fixture".into())))
            } else {
                assert!(remaining < budget);
                ready(Ok(vec![7]))
            }
        }).await.unwrap();
        assert_eq!(calls, 2);
        assert_eq!(bytes, [7]);

        for status in [400, 401, 403, 404, 410, 429, 500, 503] {
            let mut calls = 0;
            let result = retry_attachment_read(budget, |_| {
                calls += 1;
                ready(Err(classify_better_upload_http_error(status, b"{}")))
            }).await;
            assert!(result.is_err());
            assert_eq!(calls, if status >= 500 { 2 } else { 1 });
        }
        let mut calls = 0;
        let result = retry_attachment_read(budget, |_| {
            calls += 1;
            ready(Err(S3StorageError::IntegrityFailed("fixture".into())))
        }).await;
        assert!(result.is_err());
        assert_eq!(calls, 1);
    }

    use crate::crypto::{ed25519_public_key, ed25519_verify};
    use chrono::TimeZone;
    use std::sync::Mutex;
    use tokio::net::TcpListener;

    const VECTOR_FILE_KEY: &str = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"; // 0x42 * 32
    const VECTOR_BLOB: &str = "enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno"; // 0x7a * 32
    const TEST_ACC: &str = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const TEST_DEV: &str = "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const TEST_STG: &str = "stg_aaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn sample_s3_config(endpoint: &str, allow_insecure_local: bool) -> UserS3StorageConfig {
        UserS3StorageConfig {
            v: 1,
            storage_id: TEST_STG.to_owned(),
            enabled: true,
            provider: S3Provider::Minio,
            endpoint: endpoint.to_owned(),
            region: "us-east-1".to_owned(),
            bucket: "bosun-blobs".to_owned(),
            prefix: "bosun/".to_owned(),
            access_key_id: "AKIA_BOSUN_TEST_KEY".to_owned(),
            secret_access_key: "SecretKey_NeverLeak_987654321".to_owned(),
            force_path_style: true,
            allow_insecure_local,
            updated_at: 1_760_000_000_000,
            key_rotated_at: None,
        }
    }

    // Minimal async HTTP/1.1 request reader for loopback mock servers
    async fn read_mock_http_request(
        stream: &mut TcpStream,
    ) -> Option<(String, String, Vec<(String, String)>, Vec<u8>)> {
        let mut buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 4096];
        let hdr_end = loop {
            if let Some(idx) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break idx;
            }
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
        };
        let hdr_text = std::str::from_utf8(&buf[..hdr_end]).ok()?;
        let mut lines = hdr_text.split("\r\n");
        let first = lines.next()?;
        let mut parts = first.split_whitespace();
        let method = parts.next()?.to_owned();
        let path = parts.next()?.to_owned();
        let mut headers = Vec::new();
        let mut content_len = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                let lk = k.trim().to_ascii_lowercase();
                let tv = v.trim().to_owned();
                if lk == "content-length" {
                    content_len = tv.parse::<usize>().unwrap_or(0);
                }
                headers.push((lk, tv));
            }
        }
        let mut body = buf[hdr_end + 4..].to_vec();
        while body.len() < content_len {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(content_len);
        Some((method, path, headers, body))
    }

    async fn write_mock_http_response(
        stream: &mut TcpStream,
        status: u16,
        reason: &str,
        extra_headers: &[(&str, &str)],
        body: &[u8],
    ) {
        let mut resp = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (k, v) in extra_headers {
            resp.push_str(&format!("{k}: {v}\r\n"));
        }
        resp.push_str("\r\n");
        let _ = stream.write_all(resp.as_bytes()).await;
        if !body.is_empty() {
            let _ = stream.write_all(body).await;
        }
        let _ = stream.flush().await;
    }

    async fn spawn_mock_sigv4_s3(
        bucket: &'static str,
        region: &'static str,
        access_key: &'static str,
        secret_key: &'static str,
    ) -> (String, Arc<Mutex<HashMap<String, Vec<u8>>>>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let endpoint = format!("http://127.0.0.1:{}", addr.port());
        let objects: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        let objects_srv = objects.clone();
        let endpoint_srv = endpoint.clone();

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let objects = objects_srv.clone();
                let endpoint = endpoint_srv.clone();
                tokio::spawn(async move {
                    let Some((method, target, headers, body)) = read_mock_http_request(&mut stream).await else {
                        return;
                    };
                    let get_hdr = |name: &str| -> Option<String> {
                        headers
                            .iter()
                            .find(|(k, _)| k == name)
                            .map(|(_, v)| v.clone())
                    };
                    let auth = get_hdr("authorization").unwrap_or_default();
                    let amz_date = get_hdr("x-amz-date").unwrap_or_default();
                    let payload_hash = get_hdr("x-amz-content-sha256").unwrap_or_default();

                    // Parse x-amz-date YYYYMMDDTHHMMSSZ and recompute SigV4 mathematically
                    let parsed_dt = chrono::NaiveDateTime::parse_from_str(&amz_date, "%Y%m%dT%H%M%SZ")
                        .ok()
                        .map(|ndt| Utc.from_utc_datetime(&ndt));
                    let Some(req_dt) = parsed_dt else {
                        let xml = b"<Error><Code>SignatureDoesNotMatch</Code><Message>bad date</Message></Error>";
                        write_mock_http_response(&mut stream, 403, "Forbidden", &[], xml).await;
                        return;
                    };
                    let full_url = parse_http_url(&format!("{endpoint}{target}"), true).unwrap();
                    let expected = sign_s3_request(
                        &method,
                        &full_url,
                        region,
                        access_key,
                        secret_key,
                        if method == "PUT" { &body } else { &[] },
                        req_dt,
                    );
                    let exp_hash = &expected[1].1;
                    let exp_auth = &expected[2].1;
                    if exp_hash != &payload_hash || exp_auth != &auth {
                        let xml = b"<Error><Code>SignatureDoesNotMatch</Code><Message>mismatch</Message></Error>";
                        write_mock_http_response(&mut stream, 403, "Forbidden", &[], xml).await;
                        return;
                    }

                    let trimmed = full_url.path.trim_start_matches('/');
                    let Some((req_bucket, key)) = trimmed.split_once('/') else {
                        let xml = b"<Error><Code>NoSuchBucket</Code><Message>missing</Message></Error>";
                        write_mock_http_response(&mut stream, 404, "Not Found", &[], xml).await;
                        return;
                    };
                    if req_bucket != bucket {
                        let xml = b"<Error><Code>NoSuchBucket</Code><Message>wrong bucket</Message></Error>";
                        write_mock_http_response(&mut stream, 404, "Not Found", &[], xml).await;
                        return;
                    }

                    match method.as_str() {
                        "PUT" => {
                            objects.lock().unwrap().insert(key.to_owned(), body);
                            write_mock_http_response(&mut stream, 200, "OK", &[], &[]).await;
                        }
                        "GET" => {
                            let found = objects.lock().unwrap().get(key).cloned();
                            match found {
                                Some(data) => {
                                    write_mock_http_response(
                                        &mut stream,
                                        200,
                                        "OK",
                                        &[("Content-Type", "application/octet-stream")],
                                        &data,
                                    )
                                    .await;
                                }
                                None => {
                                    let xml = b"<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>";
                                    write_mock_http_response(&mut stream, 404, "Not Found", &[], xml).await;
                                }
                            }
                        }
                        "DELETE" => {
                            let existed = objects.lock().unwrap().remove(key).is_some();
                            if existed {
                                write_mock_http_response(&mut stream, 204, "No Content", &[], &[]).await;
                            } else {
                                let xml = b"<Error><Code>NoSuchKey</Code><Message>missing</Message></Error>";
                                write_mock_http_response(&mut stream, 404, "Not Found", &[], xml).await;
                            }
                        }
                        _ => {
                            write_mock_http_response(&mut stream, 405, "Method Not Allowed", &[], &[]).await;
                        }
                    }
                });
            }
        });

        (endpoint, objects, handle)
    }

    async fn spawn_mock_better_upload_server(
        expected_pub: [u8; 32],
    ) -> (
        String,
        Arc<Mutex<HashMap<String, Vec<u8>>>>,
        Arc<Mutex<Vec<String>>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let objects: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        let committed: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
        let calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        let objects_srv = objects.clone();
        let committed_srv = committed.clone();
        let calls_srv = calls.clone();
        let origin_srv = origin.clone();

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let objects = objects_srv.clone();
                let committed = committed_srv.clone();
                let calls = calls_srv.clone();
                let origin = origin_srv.clone();
                tokio::spawn(async move {
                    let Some((method, target, headers, body)) = read_mock_http_request(&mut stream).await else {
                        return;
                    };
                    let path = target.split('?').next().unwrap_or(&target);
                    calls.lock().unwrap().push(format!("{method} {path}"));
                    let get_hdr = |name: &str| -> Option<String> {
                        headers
                            .iter()
                            .find(|(k, _)| k == name)
                            .map(|(_, v)| v.clone())
                    };

                    // Verify Bosun-Device Ed25519 signature on control endpoints
                    if matches!(
                        path,
                        BETTER_UPLOAD_PATH | BETTER_UPLOAD_COMMIT_PATH | BETTER_UPLOAD_DOWNLOAD_PATH
                    ) {
                        let auth = get_hdr("authorization").unwrap_or_default();
                        if !auth.starts_with("Bosun-Ticket ") {
                            let Some(parsed) = parse_device_http_auth_header(&auth) else {
                                let err = br#"{"code":"unauthorized"}"#;
                                write_mock_http_response(&mut stream, 401, "Unauthorized", &[], err).await;
                                return;
                            };
                            let body_sha = b64u(&sha256_parts(&[&body]));
                            let digest = http_device_auth_digest(
                                &parsed.account,
                                &parsed.device,
                                &method,
                                path,
                                &origin,
                                parsed.ts,
                                &parsed.nonce,
                                &body_sha,
                            )
                            .unwrap();
                            let sig = from_b64u_fixed::<64>(&parsed.sig).unwrap();
                            if !ed25519_verify(&expected_pub, &digest, &sig) {
                                let err = br#"{"code":"unauthorized"}"#;
                                write_mock_http_response(&mut stream, 401, "Unauthorized", &[], err).await;
                                return;
                            }
                        }
                    }

                    if method == "POST" && path == BETTER_UPLOAD_PATH {
                        let req: Value = serde_json::from_slice(&body).unwrap();
                        let name = req["files"][0]["name"].as_str().unwrap().to_owned();
                        let resp = json!({
                            "files": [{
                                "signedUrl": format!("{origin}/presigned/{name}?X-Amz-Signature=ok"),
                                "headers": {
                                    "x-amz-acl": "private",
                                    "authorization": "Bearer must-be-stripped"
                                }
                            }],
                            "metadata": {}
                        });
                        let bytes = serde_json::to_vec(&resp).unwrap();
                        write_mock_http_response(
                            &mut stream,
                            200,
                            "OK",
                            &[("Content-Type", "application/json")],
                            &bytes,
                        )
                        .await;
                    } else if method == "PUT" && path.starts_with("/presigned/") {
                        // Presigned PUT MUST NOT carry Authorization and MUST carry filtered x-amz-acl
                        if get_hdr("authorization").is_some()
                            || get_hdr("x-amz-acl").as_deref() != Some("private")
                        {
                            write_mock_http_response(&mut stream, 403, "Forbidden", &[], &[]).await;
                            return;
                        }
                        let blob = path.trim_start_matches("/presigned/").to_owned();
                        objects.lock().unwrap().insert(blob, body);
                        write_mock_http_response(&mut stream, 200, "OK", &[], &[]).await;
                    } else if method == "POST" && path == BETTER_UPLOAD_COMMIT_PATH {
                        let req: Value = serde_json::from_slice(&body).unwrap();
                        let blob = req["blob"].as_str().unwrap().to_owned();
                        committed
                            .lock()
                            .unwrap()
                            .insert(blob.clone(), format!("/presigned/{blob}"));
                        let resp = json!({
                            "blob": blob,
                            "expiresAt": Utc::now().timestamp_millis() + 86_400_000,
                        });
                        let bytes = serde_json::to_vec(&resp).unwrap();
                        write_mock_http_response(
                            &mut stream,
                            200,
                            "OK",
                            &[("Content-Type", "application/json")],
                            &bytes,
                        )
                        .await;
                    } else if method == "POST" && path == BETTER_UPLOAD_DOWNLOAD_PATH {
                        let req: Value = serde_json::from_slice(&body).unwrap();
                        let blob = req["blob"].as_str().unwrap().to_owned();
                        let key = committed.lock().unwrap().get(&blob).cloned();
                        let Some(key) = key else {
                            write_mock_http_response(
                                &mut stream,
                                404,
                                "Not Found",
                                &[],
                                br#"{"code":"not_found"}"#,
                            )
                            .await;
                            return;
                        };
                        let resp = json!({
                            "blob": blob,
                            "url": format!("{origin}{key}?X-Amz-Signature=dl"),
                            "expiresAt": Utc::now().timestamp_millis() + 60_000,
                        });
                        let bytes = serde_json::to_vec(&resp).unwrap();
                        write_mock_http_response(
                            &mut stream,
                            200,
                            "OK",
                            &[("Content-Type", "application/json")],
                            &bytes,
                        )
                        .await;
                    } else if method == "GET" && path.starts_with("/presigned/") {
                        let blob = path.trim_start_matches("/presigned/");
                        let data = objects.lock().unwrap().get(blob).cloned();
                        match data {
                            Some(bytes) => {
                                write_mock_http_response(
                                    &mut stream,
                                    200,
                                    "OK",
                                    &[("Content-Type", "application/octet-stream")],
                                    &bytes,
                                )
                                .await;
                            }
                            None => {
                                write_mock_http_response(&mut stream, 404, "Not Found", &[], &[]).await;
                            }
                        }
                    } else {
                        write_mock_http_response(&mut stream, 404, "Not Found", &[], &[]).await;
                    }
                });
            }
        });

        (origin, objects, calls, handle)
    }

    #[test]
    fn deterministic_s3_object_dir_key_and_prefix_vectors() {
        // Exact match with packages/crypto/src/blob-s3-config.test.ts
        assert_eq!(s3_object_dir(VECTOR_FILE_KEY).unwrap(), "ngb54ym5pl7bwwyl");
        assert_eq!(
            s3_object_key("", VECTOR_FILE_KEY, VECTOR_BLOB).unwrap(),
            "ngb54ym5pl7bwwyl/enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno"
        );
        assert_eq!(
            s3_object_key("bosun/prod", VECTOR_FILE_KEY, VECTOR_BLOB).unwrap(),
            "bosun/prod/ngb54ym5pl7bwwyl/enp6enp6enp6enp6enp6enp6enp6enp6enp6enp6eno"
        );
        assert_eq!(
            s3_object_key("bosun/prod/", VECTOR_FILE_KEY, VECTOR_BLOB).unwrap(),
            s3_object_key("bosun/prod", VECTOR_FILE_KEY, VECTOR_BLOB).unwrap()
        );
        assert!(!s3_object_key("bosun", VECTOR_FILE_KEY, VECTOR_BLOB)
            .unwrap()
            .ends_with(".enc"));

        assert_eq!(normalize_s3_prefix("").unwrap(), "");
        assert_eq!(normalize_s3_prefix("bosun").unwrap(), "bosun/");
        assert_eq!(normalize_s3_prefix("a/b/c/").unwrap(), "a/b/c/");
        for bad in [
            "/leading",
            "a/../b",
            "../escape",
            "a/./b",
            "a//b",
            "a\\b",
            "bad\0null",
            "/",
            &"x".repeat(257),
            &"x".repeat(256), // adding trailing "/" exceeds 256 bytes!
        ] {
            assert!(
                normalize_s3_prefix(bad).is_err(),
                "expected invalid prefix to fail: {bad:?}"
            );
        }

        let id = generate_storage_id();
        assert!(is_user_s3_storage_id(&id));
        assert!(is_storage_id(&id));
        assert!(!is_user_s3_storage_id("future_v2:bucket-1"));
        assert!(is_storage_id("future_v2:bucket-1"));
    }

    #[test]
    fn sigv4_deterministic_vector_and_virtual_path_url_resolution() {
        let url = parse_http_url("https://s3.us-east-1.amazonaws.com/my-bucket/bosun/obj", false)
            .unwrap();
        let now = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
        let headers = sign_s3_request(
            "PUT",
            &url,
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            b"hello-bosun-s3",
            now,
        );
        assert_eq!(headers[0].0, "x-amz-date");
        assert_eq!(headers[0].1, "20260101T000000Z");
        assert_eq!(headers[1].0, "x-amz-content-sha256");
        assert_eq!(
            headers[1].1,
            "8e1aec008cb59480c2451686f235abcef9b2790b0d47f342bef63300ce2a1f92"
        );
        assert_eq!(headers[2].0, "Authorization");
        // Byte-for-byte match with packages/crypto/src/s3-client.ts:signS3Request
        assert_eq!(
            headers[2].1,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20260101/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=29e3c63bbdfd5a8b7c1a5a2ad1f16dab6121a30c81c2bb3f081e313c82629403"
        );

        // Byte-for-byte match with packages/crypto/src/better-upload-client.ts:createDeviceHttpAuthHeader
        let device_auth = create_device_http_auth_header(
            TEST_ACC,
            TEST_DEV,
            &[7u8; 32],
            "POST",
            BETTER_UPLOAD_PATH,
            "https://account.bosun.test",
            br#"{"blob":"test"}"#,
            1_700_000_000_000,
            Some("aaaaaaaaaaaaaaaaaaaaaaaa"),
        )
        .unwrap();
        assert_eq!(
            device_auth,
            "Bosun-Device eyJ2IjowLCJhY2NvdW50IjoiYWNjX2FhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIiwiZGV2aWNlIjoiZGV2X2JiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiIiwidHMiOjE3MDAwMDAwMDAwMDAsIm5vbmNlIjoiYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIiwic2lnIjoicktXMUQyNjBydzM2d1h4eUFhb1hzSmlFSlRnZmpKQnZDa1owYXQ1OG50R094QTdFdlNocThnVGFoVlEtY3d6OVMteU1hcXNXSGs2LV9xb3RkSDB0QkEifQ"
        );
        assert_eq!(
            parse_device_http_auth_header(&device_auth).unwrap().device,
            TEST_DEV
        );

        // Redacted Debug check: credentials must never appear in Debug output
        let cfg_debug = format!("{:?}", sample_s3_config("https://s3.example.com", false));
        assert!(!cfg_debug.contains("AKIA_BOSUN_TEST_KEY"));
        assert!(!cfg_debug.contains("SecretKey_NeverLeak_987654321"));

        // Strict vs lenient parse_user_s3_storage_config
        let mut with_extra =
            serde_json::to_value(sample_s3_config("https://s3.example.com", false)).unwrap();
        with_extra["futureFlag"] = json!(true);
        assert!(parse_user_s3_storage_config(&with_extra, true).is_err());
        assert!(parse_user_s3_storage_config(&with_extra, false).is_ok());

        // Path-style RFC3986 encoding + virtual-hosted resolution
        let cfg_path = sample_s3_config("https://s3.example.com/base!a'b(c)d*e", false);
        let resolved_path = resolve_s3_object_url(&cfg_path, "k/obj").unwrap();
        assert_eq!(
            resolved_path.path,
            "/base%21a%27b%28c%29d%2Ae/bosun-blobs/k/obj"
        );

        let mut cfg_vhost = sample_s3_config("https://s3.us-east-1.amazonaws.com", false);
        cfg_vhost.force_path_style = false;
        let resolved_vhost = resolve_s3_object_url(&cfg_vhost, "dir/blob").unwrap();
        assert_eq!(resolved_vhost.hostname, "bosun-blobs.s3.us-east-1.amazonaws.com");
        assert_eq!(resolved_vhost.path, "/dir/blob");

        // IP endpoint rejects virtual-hosted style
        let mut cfg_ip = sample_s3_config("http://127.0.0.1:9000", true);
        cfg_ip.force_path_style = false;
        assert_eq!(
            resolve_s3_object_url(&cfg_ip, "dir/blob").unwrap_err().code(),
            "path_style_required"
        );
    }

    #[test]
    fn ssrf_endpoint_validation_blocks_metadata_private_and_public_http() {
        assert_eq!(
            validate_s3_endpoint_url("https://s3.us-east-1.amazonaws.com", false)
                .unwrap()
                .origin(),
            "https://s3.us-east-1.amazonaws.com"
        );
        assert_eq!(
            validate_s3_endpoint_url("http://s3.us-east-1.amazonaws.com", false)
                .unwrap_err()
                .code(),
            "insecure_http"
        );
        assert_eq!(
            validate_s3_endpoint_url("http://s3.us-east-1.amazonaws.com", true)
                .unwrap_err()
                .code(),
            "insecure_http"
        );
        assert_eq!(
            validate_s3_endpoint_url("http://127.0.0.1:9000", false)
                .unwrap_err()
                .code(),
            "insecure_http"
        );
        assert_eq!(
            validate_s3_endpoint_url("https://127.0.0.1:9000", false)
                .unwrap_err()
                .code(),
            "private_address_blocked"
        );
        assert_eq!(
            validate_s3_endpoint_url("http://127.0.0.1:9000", true)
                .unwrap()
                .origin(),
            "http://127.0.0.1:9000"
        );
        assert_eq!(
            validate_s3_endpoint_url("http://[::1]:9000", true)
                .unwrap()
                .hostname,
            "[::1]"
        );

        // Metadata / link-local MUST always be blocked even with allow_insecure_local == true
        for blocked in [
            "http://169.254.169.254",
            "https://169.254.169.254",
            "http://0xa9fea9fe",
            "http://2852039166",
            "http://[::ffff:169.254.169.254]",
            "http://[fd00:ec2::254]",
            "http://[fe80::1]",
            "http://100.100.100.200",
            "http://192.0.0.192",
            "http://0.0.0.0:9000",
            "http://[::]:9000",
            "http://metadata.google.internal",
            "https://metadata.google.internal",
            "http://instance-data.ec2.internal",
        ] {
            let err = validate_s3_endpoint_url(blocked, true).unwrap_err();
            assert_eq!(
                err.code(),
                "metadata_blocked",
                "expected metadata_blocked for {blocked}, got {err:?}"
            );
        }

        // Credentials, query, fragment, dot-segments rejected
        for bad in [
            "https://user:pass@s3.example.com",
            "https://s3.example.com?foo=bar",
            "https://s3.example.com#frag",
            "https://s3.example.com/a/../b",
            "https://s3.example.com/%2e%2e/x",
            "https://s3.example.com/a%2fb",
        ] {
            assert_eq!(
                validate_s3_endpoint_url(bad, false).unwrap_err().code(),
                "invalid_endpoint",
                "expected invalid_endpoint for {bad}"
            );
        }
    }

    #[test]
    fn daemon_user_s3_storage_persists_0600_reloads_and_clears() {
        let dir = tempfile::tempdir().unwrap();
        let storage = DaemonUserS3Storage::new(dir.path().to_path_buf(), TEST_ACC.to_owned());
        let cfg_val = serde_json::to_value(sample_s3_config("https://s3.example.com", false)).unwrap();

        assert!(storage.apply_setting_value(Some(&cfg_val)));
        // Idempotent reapply returns false
        assert!(!storage.apply_setting_value(Some(&cfg_val)));
        assert!(storage.active_upload_config().is_some());
        assert!(storage.config_for_storage_id(TEST_STG).is_some());

        let cache_file = dir.path().join(S3_CACHE_FILENAME);
        let mode = fs::metadata(&cache_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        // Reload in matching account succeeds; wrong account ignores cache
        let reloaded = DaemonUserS3Storage::new(dir.path().to_path_buf(), TEST_ACC.to_owned());
        reloaded.load_cached();
        assert_eq!(reloaded.current_config(), storage.current_config());

        let other = DaemonUserS3Storage::new(
            dir.path().to_path_buf(),
            "acc_cccccccccccccccccccccccccc".to_owned(),
        );
        other.load_cached();
        assert!(other.current_config().is_none());

        // Unsupported version (v: 2) clears config and unlinks plaintext cache
        let mut unsupported = cfg_val.clone();
        unsupported["v"] = json!(2);
        assert!(storage.apply_setting_value(Some(&unsupported)));
        assert!(storage.current_config().is_none());
        assert!(!cache_file.exists());

        // Reinstall, then clear on None
        assert!(storage.apply_setting_value(Some(&cfg_val)));
        assert!(cache_file.exists());
        assert!(storage.apply_setting_value(None));
        assert!(storage.current_config().is_none());
        assert!(!cache_file.exists());
    }

    #[tokio::test]
    async fn user_s3_client_loopback_sigv4_put_get_delete_roundtrip() {
        let (endpoint, objects, handle) = spawn_mock_sigv4_s3(
            "bosun-blobs",
            "us-east-1",
            "AKIA_BOSUN_TEST_KEY",
            "SecretKey_NeverLeak_987654321",
        )
        .await;

        let client = UserS3Client::new(sample_s3_config(&endpoint, true)).unwrap();
        let plaintext = b"PRIVATE_ATTACHMENT_PLAINTEXT_NEVER_IN_S3";
        let reference = client
            .upload_blob(plaintext, Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(reference.storage_id.as_deref(), Some(TEST_STG));
        assert_eq!(objects.lock().unwrap().len(), 1);

        let expected_key = client.object_key(&reference.file_key, &reference.blob).unwrap();
        assert!(!expected_key.ends_with(".enc"));
        {
            let map = objects.lock().unwrap();
            let stored = map.get(&expected_key).expect("object stored under exact key");
            assert_eq!(&stored[..4], b"BSB0");
            assert!(!stored.windows(plaintext.len()).any(|w| w == plaintext));
        }

        let downloaded = client
            .download_blob(&reference, Duration::from_secs(10))
            .await
            .unwrap();
        assert_eq!(downloaded, plaintext);

        client
            .delete_object(&expected_key, Duration::from_secs(10))
            .await
            .unwrap();
        assert!(objects.lock().unwrap().is_empty());
        // Second delete returns 404 NoSuchKey -> idempotent Ok(())
        client
            .delete_object(&expected_key, Duration::from_secs(10))
            .await
            .unwrap();

        handle.abort();
    }

    #[tokio::test]
    async fn better_upload_client_loopback_ed25519_upload_commit_and_download() {
        let seed = [7u8; 32];
        let pub_key = ed25519_public_key(&seed);
        let (origin, objects, calls, handle) = spawn_mock_better_upload_server(pub_key).await;

        let client = BetterUploadClient::new(BetterUploadConfig {
            origin: origin.clone(),
            account: TEST_ACC.to_owned(),
            device: TEST_DEV.to_owned(),
            signing_key_seed: seed,
            allow_insecure_loopback: true,
        })
        .unwrap();

        let plaintext = b"better-upload-secret-image-bytes";
        let reference = client
            .upload_blob(
                plaintext,
                Some("thr_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert!(reference.storage_id.is_none());
        assert_eq!(objects.lock().unwrap().len(), 1);

        let downloaded = client
            .download_blob(
                &reference,
                Some("thr_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
                Duration::from_secs(10),
            )
            .await
            .unwrap();
        assert_eq!(downloaded, plaintext);

        let recorded = calls.lock().unwrap().clone();
        assert_eq!(
            recorded,
            vec![
                "POST /v0/upload".to_owned(),
                format!("PUT /presigned/{}", reference.blob),
                "POST /v0/upload/commit".to_owned(),
                "POST /v0/upload/download".to_owned(),
                format!("GET /presigned/{}", reference.blob),
            ]
        );

        // Also test WebSocket blob_put_ticket Better Upload helper
        let (ticket_ref, ticket_ct) = seal_blob(b"ticket-blob-data").unwrap();
        execute_better_upload_ticket(
            &format!("{origin}{BETTER_UPLOAD_PATH}"),
            BETTER_UPLOAD_ROUTE,
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            &ticket_ref.blob,
            &ticket_ct,
            None,
            true,
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert!(objects.lock().unwrap().contains_key(&ticket_ref.blob));

        handle.abort();
    }

    #[tokio::test]
    async fn generated_image_stays_on_writer_after_staging_storage_fallback_body() {
        const THREAD: &str = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let responder = tokio::spawn(async move {
            for (status, reason, body) in [
                (200, "OK", &b"bosun-relay\n"[..]),
                // An account that takes no thread, asked while the machine had no session to know.
                (400, "Bad Request", &br#"{"error":{"type":"rejected","message":"invalid"}}"#[..]),
                (403, "Forbidden", &br#"{"code":"forbidden"}"#[..]),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let (method, path, headers, payload) = read_mock_http_request(&mut stream).await.unwrap();
                assert_eq!((method.as_str(), path.as_str()), ("POST", BETTER_UPLOAD_PATH));
                assert!(headers.iter().any(|(name, value)| name == "authorization" && value.starts_with("Bosun-Device ")));
                let request: Value = serde_json::from_slice(&payload).unwrap();
                assert_eq!(request["metadata"]["thread"], THREAD);
                write_mock_http_response(&mut stream, status, reason, &[], body).await;
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let cache = Arc::new(LocalEncryptedBlobStore::new(
            dir.path(),
            Arc::new(|| Utc::now().timestamp_millis()),
        ).unwrap());
        let backend = DaemonBlobBackend::new(
            Arc::new(DaemonUserS3Storage::new(dir.path().to_path_buf(), TEST_ACC.to_owned())),
            cache.clone(),
            Some(BetterUploadConfig {
                origin,
                account: TEST_ACC.to_owned(),
                device: TEST_DEV.to_owned(),
                signing_key_seed: [9u8; 32],
                allow_insecure_loopback: true,
            }),
        );
        let plain = b"fixture generated image plaintext";
        let (reference, refused) = backend.store_synced_tool_image(Some(THREAD), plain).await.unwrap();
        assert!(refused.is_some());
        assert!(reference.storage_id.is_none());
        let ciphertext = cache.get_ciphertext(&reference.blob).unwrap().unwrap();
        assert_eq!(&ciphertext[..4], b"BSB0");
        assert_eq!(open_blob(&reference, &ciphertext).unwrap(), plain);
        // A file of the account that the machine just left goes nowhere.
        assert!(matches!(
            backend.publish_local_blob("acc_other", None, &reference).await,
            Err(S3StorageError::StorageUnavailable(_))
        ));
        assert!(backend.store_synced_tool_image(Some(THREAD), plain).await.unwrap().1.is_some());
        // A storage that refuses today can take it later.
        assert!(backend.store_synced_tool_image(Some(THREAD), plain).await.unwrap().1.is_some());
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn an_image_the_own_storage_refuses_waits_and_goes_there_later() {
        let dir = tempfile::tempdir().unwrap();
        let local_blobs = Arc::new(
            LocalEncryptedBlobStore::new(dir.path(), Arc::new(|| Utc::now().timestamp_millis())).unwrap(),
        );
        let user_s3 = Arc::new(DaemonUserS3Storage::new(dir.path().to_path_buf(), TEST_ACC.to_owned()));
        let backend = DaemonBlobBackend::new(user_s3.clone(), local_blobs.clone(), None);
        // Nobody listens there any more.
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
        user_s3.set_config(Some(sample_s3_config(&format!("http://{closed}"), true))).unwrap();
        let plain = b"generated while the storage was away";
        assert!(backend.upload_attachment_blob(None, plain).await.is_err());
        let (reference, refused) = backend.store_synced_tool_image(None, plain).await.unwrap();
        assert!(refused.is_some() && local_blobs.has(&reference.blob));
        assert_eq!(reference.storage_id.as_deref(), Some(TEST_STG));
        assert!(backend.publish_local_blob(TEST_ACC, None, &reference).await.is_err());

        let (endpoint, objects, server) =
            spawn_mock_sigv4_s3("bosun-blobs", "us-east-1", "AKIA_BOSUN_TEST_KEY", "SecretKey_NeverLeak_987654321").await;
        user_s3.set_config(Some(sample_s3_config(&endpoint, true))).unwrap();
        assert!(backend.publish_local_blob(TEST_ACC, None, &reference).await.unwrap());
        assert_eq!(objects.lock().unwrap().len(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn daemon_blob_backend_precedence_and_cross_device_download() {
        let dir = tempfile::tempdir().unwrap();
        let now_fn = Arc::new(|| Utc::now().timestamp_millis());
        let local_blobs = Arc::new(LocalEncryptedBlobStore::new(dir.path(), now_fn.clone()).unwrap());
        let user_s3 = Arc::new(DaemonUserS3Storage::new(
            dir.path().to_path_buf(),
            TEST_ACC.to_owned(),
        ));

        let (s3_endpoint, s3_objects, s3_handle) = spawn_mock_sigv4_s3(
            "bosun-blobs",
            "us-east-1",
            "AKIA_BOSUN_TEST_KEY",
            "SecretKey_NeverLeak_987654321",
        )
        .await;
        let seed = [9u8; 32];
        let (bu_origin, bu_objects, _, bu_handle) =
            spawn_mock_better_upload_server(ed25519_public_key(&seed)).await;

        let bu_cfg = BetterUploadConfig {
            origin: bu_origin,
            account: TEST_ACC.to_owned(),
            device: TEST_DEV.to_owned(),
            signing_key_seed: seed,
            allow_insecure_loopback: true,
        };

        let backend = DaemonBlobBackend::new(
            user_s3.clone(),
            local_blobs.clone(),
            Some(bu_cfg.clone()),
        );

        // 1. User S3 enabled -> takes precedence over Better Upload & local
        user_s3
            .set_config(Some(sample_s3_config(&s3_endpoint, true)))
            .unwrap();
        let ref_s3 = backend
            .upload_attachment_blob(None, b"payload-via-user-s3")
            .await
            .unwrap();
        assert_eq!(ref_s3.storage_id.as_deref(), Some(TEST_STG));
        assert_eq!(s3_objects.lock().unwrap().len(), 1);
        assert!(bu_objects.lock().unwrap().is_empty());
        assert!(local_blobs.has(&ref_s3.blob));

        // Pause User S3 (enabled = false): uploads fall back to Better Upload,
        // while downloads for existing storageId STILL resolve via User S3!
        let mut paused = sample_s3_config(&s3_endpoint, true);
        paused.enabled = false;
        user_s3.set_config(Some(paused)).unwrap();

        let ref_bu = backend
            .upload_attachment_blob(None, b"payload-via-better-upload")
            .await
            .unwrap();
        assert!(ref_bu.storage_id.is_none());
        assert_eq!(bu_objects.lock().unwrap().len(), 1);
        assert!(local_blobs.has(&ref_bu.blob));

        // 2. Cross-device download: fresh empty local_blobs cache misses locally,
        // fetches from User S3 (even while paused) and Better Upload, and populates local cache!
        let dir2 = tempfile::tempdir().unwrap();
        let cold_local = Arc::new(LocalEncryptedBlobStore::new(dir2.path(), now_fn).unwrap());
        let cold_backend =
            DaemonBlobBackend::new(user_s3.clone(), cold_local.clone(), Some(bu_cfg));

        assert!(!cold_local.has(&ref_s3.blob));
        let dl_s3 = cold_backend
            .download_attachment_blob(None, &ref_s3)
            .await
            .unwrap();
        assert_eq!(dl_s3, b"payload-via-user-s3");
        assert!(cold_local.has(&ref_s3.blob));

        assert!(!cold_local.has(&ref_bu.blob));
        let dl_bu = cold_backend
            .download_attachment_blob(None, &ref_bu)
            .await
            .unwrap();
        assert_eq!(dl_bu, b"payload-via-better-upload");
        assert!(cold_local.has(&ref_bu.blob));

        // 3. Neither User S3 enabled nor Better Upload configured -> local relay fallback
        cold_backend.set_better_upload(None);
        let ref_local = cold_backend
            .upload_attachment_blob(None, b"payload-local-only")
            .await
            .unwrap();
        assert!(ref_local.storage_id.is_none());
        assert!(cold_local.has(&ref_local.blob));
        assert_eq!(
            cold_backend
                .download_attachment_blob(None, &ref_local)
                .await
                .unwrap(),
            b"payload-local-only"
        );

        s3_handle.abort();
        bu_handle.abort();
    }
}
