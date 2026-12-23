//! BSB0 encrypted chunked blob format matching `packages/crypto/src/blob.ts`.

use serde::{Deserialize, Serialize};

use crate::{
    CryptoError, b64u, base32_encode, from_b64u_fixed, is_blob_id, random_bytes, sha256,
    sha256_parts, xchacha20poly1305_open, xchacha20poly1305_seal,
};

pub const BLOB_CHUNK_BYTES: usize = 65_536;
pub const MAX_BLOB_PLAINTEXT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_STORAGE_ID_LENGTH: usize = 64;
pub const MAX_S3_PREFIX_BYTES: usize = 256;

const MAGIC: &[u8; 4] = b"BSB0";
const AAD: &[u8] = b"bosun/blob/v0";
const S3_DIR_DOMAIN: &[u8] = b"bosun/s3-object-dir/v0\0";
const HEADER_BYTES: usize = 20;
const TAG_BYTES: usize = 16;

/// Reference to a sealed BSB0 blob stored inside an encrypted message, draft, or artifact body (§3.6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobReference {
    pub blob: String,
    pub file_key: String,
    pub size: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
}

pub fn is_storage_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_STORAGE_ID_LENGTH
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub fn is_user_s3_storage_id(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("stg_") else {
        return false;
    };
    rest.len() == 26
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn generate_storage_id() -> String {
    let raw = random_bytes::<17>();
    format!("stg_{}", &base32_encode(&raw)[..26])
}

pub fn normalize_s3_prefix(raw: &str) -> Result<String, CryptoError> {
    if raw.len() > MAX_S3_PREFIX_BYTES {
        return Err(CryptoError::InvalidBlob(
            "S3 prefix exceeds 256 bytes".into(),
        ));
    }
    if raw.is_empty() {
        return Ok(String::new());
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'\\') {
        return Err(CryptoError::InvalidBlob(
            "S3 prefix contains forbidden characters".into(),
        ));
    }
    if raw.starts_with('/') {
        return Err(CryptoError::InvalidBlob(
            "S3 prefix must not start with /".into(),
        ));
    }
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(CryptoError::InvalidBlob(
            "S3 prefix must not be only slashes".into(),
        ));
    }
    if trimmed.contains("//") {
        return Err(CryptoError::InvalidBlob(
            "S3 prefix must not contain empty path segments".into(),
        ));
    }
    if trimmed.split('/').any(|seg| seg == "." || seg == "..") {
        return Err(CryptoError::InvalidBlob(
            "S3 prefix must not contain dot segments".into(),
        ));
    }
    let normalized = format!("{trimmed}/");
    if normalized.len() > MAX_S3_PREFIX_BYTES {
        return Err(CryptoError::InvalidBlob(
            "normalized S3 prefix exceeds 256 bytes".into(),
        ));
    }
    Ok(normalized)
}

pub fn is_valid_s3_prefix(value: &str) -> bool {
    normalize_s3_prefix(value).is_ok()
}

pub fn s3_object_dir(file_key: &str) -> Result<String, CryptoError> {
    let key_bytes = from_b64u_fixed::<32>(file_key)?;
    let digest = sha256_parts(&[S3_DIR_DOMAIN, &key_bytes]);
    Ok(base32_encode(&digest)[..16].to_owned())
}

pub fn s3_object_key(prefix: &str, file_key: &str, blob: &str) -> Result<String, CryptoError> {
    if !is_blob_id(blob) {
        return Err(CryptoError::InvalidBlob("invalid blob id".into()));
    }
    let norm = normalize_s3_prefix(prefix)?;
    let dir = s3_object_dir(file_key)?;
    Ok(format!("{norm}{dir}/{blob}"))
}

fn chunk_count(size: usize) -> usize {
    size.div_ceil(BLOB_CHUNK_BYTES).max(1)
}

pub fn blob_ciphertext_bytes(size: usize) -> Result<usize, CryptoError> {
    if size > MAX_BLOB_PLAINTEXT_BYTES {
        return Err(CryptoError::InvalidBlob(
            "invalid blob plaintext size".into(),
        ));
    }
    Ok(HEADER_BYTES + size + TAG_BYTES * chunk_count(size))
}

/// Encrypts `plaintext` into a BSB0 chunked object with a random 32-byte key and 16-byte nonce prefix.
pub fn seal_blob(plaintext: &[u8]) -> Result<(BlobReference, Vec<u8>), CryptoError> {
    let prefix = random_bytes::<16>();
    let key = random_bytes::<32>();
    seal_blob_with_key(plaintext, &key, &prefix)
}

/// Deterministic BSB0 encryption with explicit `key` and 16-byte nonce `prefix`.
pub fn seal_blob_with_key(
    plaintext: &[u8],
    key: &[u8; 32],
    prefix: &[u8; 16],
) -> Result<(BlobReference, Vec<u8>), CryptoError> {
    let size = plaintext.len();
    let total_len = blob_ciphertext_bytes(size)?;
    let mut ciphertext = Vec::with_capacity(total_len);
    ciphertext.extend_from_slice(MAGIC);
    ciphertext.extend_from_slice(prefix);

    let chunks = chunk_count(size);
    let mut nonce = [0u8; 24];
    nonce[..16].copy_from_slice(prefix);

    for index in 0..chunks {
        let start = index * BLOB_CHUNK_BYTES;
        let end = (start + BLOB_CHUNK_BYTES).min(size);
        let chunk = &plaintext[start..end];
        nonce[16..20].copy_from_slice(&(index as u32).to_be_bytes());
        nonce[20..23].fill(0);
        nonce[23] = if index + 1 == chunks { 1 } else { 0 };
        let sealed = xchacha20poly1305_seal(key, &nonce, chunk, AAD)?;
        ciphertext.extend_from_slice(&sealed);
    }

    let digest = b64u(&sha256(&ciphertext));
    Ok((
        BlobReference {
            blob: digest,
            file_key: b64u(key),
            size,
            storage_id: None,
        },
        ciphertext,
    ))
}

/// Verifies the full ciphertext digest and decrypts every chunk of a BSB0 blob.
/// Releases plaintext only after all chunks authenticate cleanly.
pub fn open_blob(
    reference: &BlobReference,
    ciphertext: &[u8],
    digest_verified: bool,
) -> Result<Vec<u8>, CryptoError> {
    let key = from_b64u_fixed::<32>(&reference.file_key)?;
    let _ = from_b64u_fixed::<32>(&reference.blob)?;
    let expected_len = blob_ciphertext_bytes(reference.size)?;
    if ciphertext.len() != expected_len {
        return Err(CryptoError::InvalidBlob("invalid blob length".into()));
    }
    if &ciphertext[..4] != MAGIC {
        return Err(CryptoError::InvalidBlob("invalid blob header".into()));
    }
    if !digest_verified && b64u(&sha256(ciphertext)) != reference.blob {
        return Err(CryptoError::InvalidBlob("invalid blob digest".into()));
    }

    let prefix = &ciphertext[4..HEADER_BYTES];
    let mut plaintext = Vec::with_capacity(reference.size);
    let chunks = chunk_count(reference.size);
    let mut nonce = [0u8; 24];
    nonce[..16].copy_from_slice(prefix);

    for index in 0..chunks {
        let start = index * BLOB_CHUNK_BYTES;
        let offset = HEADER_BYTES + index * (BLOB_CHUNK_BYTES + TAG_BYTES);
        let chunk_plain_len = BLOB_CHUNK_BYTES.min(reference.size - start);
        let ct_len = chunk_plain_len + TAG_BYTES;
        nonce[16..20].copy_from_slice(&(index as u32).to_be_bytes());
        nonce[20..23].fill(0);
        nonce[23] = if index + 1 == chunks { 1 } else { 0 };
        let chunk = xchacha20poly1305_open(&key, &nonce, &ciphertext[offset..offset + ct_len], AAD)?;
        plaintext.extend_from_slice(&chunk);
    }
    Ok(plaintext)
}
