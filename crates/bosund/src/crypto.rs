//! Wire-compatible E2E cryptography matching `@bosun/crypto`, `@bosun/identity`, and `@bosun/protocol`.
//!
//! - Ed25519 signing and strict RFC 8032 verification (`verify_strict`, matching `{ zip215: false }`)
//! - X25519 + libsodium `crypto_box_seal` (HSalsa20 + BLAKE2b-192 + XSalsa20-Poly1305)
//! - XChaCha20-Poly1305 AEAD (24-byte nonce) with RFC 8785 JCS header AAD for records, frames, discovery
//! - IETF ChaCha20-Poly1305 AEAD (12-byte nonce)
//! - HKDF-SHA256 account derivation & Crockford base32 recovery codes
//! - RFC 4648 lowercase base32 account/device/thread/derived IDs

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use blake2::digest::VariableOutput;
use blake2::Blake2bVar;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, XChaCha20Poly1305, XNonce};
use crypto_box::{PublicKey as BoxPublicKey, SalsaBox, SecretKey as BoxSecretKey};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use thiserror::Error;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

use crate::protocol::{
    CommandEnvelope, CommandHeader, DiscoveryEnvelope, DiscoveryHeader, FrameEnvelope, FrameHeader,
    RecordEnvelope, RecordHeader, PROTOCOL_VERSION,
};

const RFC4648_LOWER: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_BODY_LEN: usize = 26; // 130 bits of SHA-256
const RECOVERY_ENTROPY_LEN: usize = 16;
const RECOVERY_CHECK_LEN: usize = 4;
const RECOVERY_SALT_V0: &[u8] = b"bosun/recovery/v0";
const RECOVERY_SALT_V1: &[u8] = b"bosun/recovery/v1";

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("invalid length: expected {expected}, got {actual}")]
    InvalidLength { expected: usize, actual: usize },
    #[error("invalid base64url encoding")]
    InvalidBase64Url,
    #[error("invalid recovery code: {0}")]
    BadRecoveryCode(String),
    #[error("invalid JSON canonicalization input: {0}")]
    Canonicalization(String),
    #[error("invalid signature")]
    BadSignature,
    #[error("decryption failed")]
    DecryptFailed,
    #[error("invalid envelope: {0}")]
    InvalidEnvelope(String),
    #[error("invalid key material: {0}")]
    InvalidKey(String),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}

// ---------------------------------------------------------------------------
// Base64url, Base32, Hashing, KDF
// ---------------------------------------------------------------------------

/// Canonical unpadded base64url (protocol §2).
pub fn b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decodes canonical unpadded base64url, rejecting padding and non-canonical encodings.
///
/// `base64::engine::general_purpose::URL_SAFE_NO_PAD` uses `DecodePaddingMode::RequireNone`
/// and `decode_allow_trailing_bits: false`, which strictly enforces canonical unpadded base64url
/// (rejecting non-alphabet bytes, padding, `len % 4 == 1`, and non-zero trailing bits) in a
/// single pass without re-encoding.
pub fn from_b64u(text: &str) -> Result<Vec<u8>, CryptoError> {
    URL_SAFE_NO_PAD
        .decode(text)
        .map_err(|_| CryptoError::InvalidBase64Url)
}

#[inline]
const fn canonical_b64u_len(byte_len: usize) -> usize {
    let full = (byte_len / 3) * 4;
    match byte_len % 3 {
        0 => full,
        1 => full + 2,
        _ => full + 3,
    }
}

pub fn from_b64u_fixed<const N: usize>(text: &str) -> Result<[u8; N], CryptoError> {
    if text.len() == canonical_b64u_len(N) {
        let mut out = [0u8; N];
        let written = URL_SAFE_NO_PAD
            .decode_slice(text, &mut out)
            .map_err(|_| CryptoError::InvalidBase64Url)?;
        if written == N {
            return Ok(out);
        }
        return Err(CryptoError::InvalidLength {
            expected: N,
            actual: written,
        });
    }
    let bytes = from_b64u(text)?;
    bytes.try_into().map_err(|v: Vec<u8>| CryptoError::InvalidLength {
        expected: N,
        actual: v.len(),
    })
}

/// RFC 4648 lowercase base32 without padding.
pub fn base32_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 8 + 4) / 5);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for &b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            let idx = ((acc >> (bits - 5)) & 31) as usize;
            out.push(RFC4648_LOWER[idx] as char);
            bits -= 5;
        }
        acc &= (1u32 << bits) - 1;
    }
    if bits > 0 {
        let idx = ((acc << (5 - bits)) & 31) as usize;
        out.push(RFC4648_LOWER[idx] as char);
    }
    out
}

pub fn sha256_parts(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

pub fn hkdf_sha256(ikm: &[u8], salt: &[u8], info: &[u8], len: usize) -> Result<Vec<u8>, CryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = vec![0u8; len];
    hk.expand(info, &mut okm)
        .map_err(|_| CryptoError::InvalidLength {
            expected: len,
            actual: 0,
        })?;
    Ok(okm)
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(message);
    mac.finalize().into_bytes().into()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    OsRng.fill_bytes(&mut out);
    out
}

// ---------------------------------------------------------------------------
// RFC 8785 JSON Canonicalization Scheme (JCS)
// ---------------------------------------------------------------------------

/// Serializes a `serde_json::Value` according to RFC 8785 (matching `packages/crypto/src/canonical.ts`).
pub fn canonicalize_value(value: &Value) -> Result<String, CryptoError> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Ok(out)
}

pub fn canonicalize<T: Serialize>(value: &T) -> Result<String, CryptoError> {
    let json = serde_json::to_value(value)?;
    canonicalize_value(&json)
}

pub fn canonical_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, CryptoError> {
    Ok(canonicalize(value)?.into_bytes())
}

/// Validates a canonical 43-character base64url SHA-256 digest (`@bosun/protocol` `isSpawnDigest`).
pub fn is_spawn_digest(value: &str) -> bool {
    if value.len() != 43
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return false;
    }
    from_b64u(value).is_ok_and(|bytes| bytes.len() == 32 && b64u(&bytes) == value)
}

fn write_canonical(value: &Value, out: &mut String) -> Result<(), CryptoError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::String(s) => {
            let escaped = serde_json::to_string(s)?;
            out.push_str(&escaped);
        }
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err(CryptoError::Canonicalization(
                        "JCS numbers must be finite".into(),
                    ));
                }
                if f == 0.0 {
                    out.push('0');
                } else if f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 {
                    out.push_str(&(f as i64).to_string());
                } else {
                    out.push_str(&serde_json::to_string(&f)?);
                }
            } else {
                return Err(CryptoError::Canonicalization("unrepresentable number".into()));
            }
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            // RFC 8785 §3.2.3: sort property names by UTF-16 code units.
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (idx, (k, v)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k)?);
                out.push(':');
                write_canonical(v, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Key & Identity Primitives (§11.1, §11.3)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceRole {
    Client,
    Machine,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountKeys {
    pub account: String,
    pub recovery_version: Option<u8>,
    pub root_seed: [u8; 32],
    pub root_public: [u8; 32],
    pub rbox_secret: [u8; 32],
    pub rbox_public: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceIdentity {
    pub device: String,
    pub role: DeviceRole,
    pub sign_seed: [u8; 32],
    pub sign_public: [u8; 32],
    pub box_secret: [u8; 32],
    pub box_public: [u8; 32],
}

/// Wire-compatible `StoredDevice` (`{ v: 0, t: "device_key", device, role, sign, box }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredDevice {
    pub v: u8,
    pub t: String,
    pub device: String,
    pub role: DeviceRole,
    pub sign: String,
    #[serde(rename = "box")]
    pub box_key: String,
}

pub fn ed25519_public_key(seed: &[u8; 32]) -> [u8; 32] {
    SigningKey::from_bytes(seed).verifying_key().to_bytes()
}

pub fn x25519_public_key(secret: &[u8; 32]) -> [u8; 32] {
    let sk = X25519StaticSecret::from(*secret);
    X25519PublicKey::from(&sk).to_bytes()
}

pub fn x25519_shared_secret(secret: &[u8; 32], peer_public: &[u8; 32]) -> [u8; 32] {
    let sk = X25519StaticSecret::from(*secret);
    let pk = X25519PublicKey::from(*peer_public);
    sk.diffie_hellman(&pk).to_bytes()
}

pub fn is_account_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("acc_") else {
        return false;
    };
    rest.len() == ID_BODY_LEN && rest.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_device_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("dev_") else {
        return false;
    };
    rest.len() == ID_BODY_LEN && rest.bytes().all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn account_id_of(root_public_key: &[u8; 32]) -> String {
    let digest = sha256_parts(&[root_public_key]);
    format!("acc_{}", &base32_encode(&digest)[..ID_BODY_LEN])
}

pub fn device_id_of(sign_public_key: &[u8; 32]) -> String {
    let digest = sha256_parts(&[sign_public_key]);
    format!("dev_{}", &base32_encode(&digest)[..ID_BODY_LEN])
}

pub fn thread_id_of(account: &str, writer: &str, nonce: &str) -> Result<String, CryptoError> {
    #[derive(Serialize)]
    struct ThreadIdInput<'a> {
        v: u8,
        t: &'static str,
        account: &'a str,
        writer: &'a str,
        nonce: &'a str,
    }
    let bytes = canonical_bytes(&ThreadIdInput {
        v: PROTOCOL_VERSION,
        t: "thread_id",
        account,
        writer,
        nonce,
    })?;
    let digest = sha256_parts(&[&bytes]);
    Ok(format!("thr_{}", &base32_encode(&digest)[..ID_BODY_LEN]))
}

pub fn key_commit(secret: &[u8]) -> String {
    b64u(&sha256_parts(&[b"bosun/key-commit/v0", secret]))
}

fn derived_command_id(prefix: &str, domain: &str, from: &str, to: &str, id: &str) -> Result<String, CryptoError> {
    #[derive(Serialize)]
    struct Ref<'a> {
        from: &'a str,
        to: &'a str,
        id: &'a str,
    }
    let jcs = canonical_bytes(&Ref { from, to, id })?;
    let digest = sha256_parts(&[domain.as_bytes(), &[0u8], &jcs]);
    Ok(format!("{prefix}{}", &base32_encode(&digest)[..ID_BODY_LEN]))
}

pub fn user_message_item_id(from: &str, to: &str, id: &str) -> Result<String, CryptoError> {
    derived_command_id("msg_", "bosun/user-message/v0", from, to, id)
}

pub fn result_command_id(from: &str, to: &str, id: &str) -> Result<String, CryptoError> {
    derived_command_id("res_", "bosun/command-result/v0", from, to, id)
}

pub fn command_digest<T: Serialize>(body: &T) -> Result<String, CryptoError> {
    let jcs = canonical_bytes(body)?;
    Ok(b64u(&sha256_parts(&[&jcs])))
}

// ---------------------------------------------------------------------------
// Recovery Code & Account Key Derivation (§11.1)
// ---------------------------------------------------------------------------

fn recovery_checksum(entropy: &[u8; RECOVERY_ENTROPY_LEN], account: Option<&str>) -> [u8; RECOVERY_CHECK_LEN] {
    let domain = match account {
        Some(acc) => format!("bosun/recovery-check/v1{acc}"),
        None => "bosun/recovery-check/v0".to_owned(),
    };
    let hash = sha256_parts(&[domain.as_bytes(), entropy]);
    [hash[0], hash[1], hash[2], hash[3]]
}

fn crockford_encode_20(bytes: &[u8; 20]) -> String {
    let mut out = String::with_capacity(32);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for &b in bytes {
        acc = (acc << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            out.push(CROCKFORD[((acc >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
        acc &= (1u32 << bits) - 1;
    }
    out
}

pub fn recovery_code_of(
    entropy: &[u8; RECOVERY_ENTROPY_LEN],
    account: Option<&str>,
) -> Result<String, CryptoError> {
    if let Some(acc) = account {
        if !is_account_id(acc) {
            return Err(CryptoError::BadRecoveryCode("not an account id".into()));
        }
    }
    let check = recovery_checksum(entropy, account);
    let mut payload = [0u8; 20];
    payload[..16].copy_from_slice(entropy);
    payload[16..20].copy_from_slice(&check);
    let raw = crockford_encode_20(&payload);
    let groups: Vec<&str> = raw.as_bytes().chunks(4).map(|c| std::str::from_utf8(c).unwrap()).collect();
    let joined = groups.join("-");
    Ok(match account {
        Some(acc) => format!("B1-{}-{joined}", &acc[4..]),
        None => joined,
    })
}

pub fn parse_recovery_code(code: &str) -> Result<([u8; RECOVERY_ENTROPY_LEN], Option<String>), CryptoError> {
    let trimmed = code.trim();
    let (account, payload_str) = if trimmed.len() >= 3
        && (trimmed.starts_with('B') || trimmed.starts_with('b'))
        && trimmed.as_bytes()[1].is_ascii_digit()
        && trimmed.as_bytes()[2] == b'-'
    {
        if trimmed.as_bytes()[1] != b'1' {
            return Err(CryptoError::BadRecoveryCode(
                "unsupported recovery code version".into(),
            ));
        }
        if trimmed.len() <= 30 || trimmed.as_bytes()[29] != b'-' {
            return Err(CryptoError::BadRecoveryCode(
                "malformed recovery code account suffix".into(),
            ));
        }
        let acc = format!("acc_{}", &trimmed[3..29]);
        if !is_account_id(&acc) {
            return Err(CryptoError::BadRecoveryCode(
                "invalid account id in recovery code".into(),
            ));
        }
        (Some(acc), &trimmed[30..])
    } else {
        (None, trimmed)
    };

    let normalized: String = payload_str
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| match c.to_ascii_uppercase() {
            'I' | 'L' => '1',
            'O' => '0',
            other => other,
        })
        .collect();
    if normalized.len() != 32 {
        return Err(CryptoError::BadRecoveryCode(
            "recovery code must have 32 characters".into(),
        ));
    }

    let mut out = [0u8; 20];
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut idx = 0usize;
    for ch in normalized.bytes() {
        let v = CROCKFORD
            .iter()
            .position(|&c| c == ch)
            .ok_or_else(|| CryptoError::BadRecoveryCode("invalid Crockford character".into()))?
            as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            out[idx] = ((acc >> (bits - 8)) & 0xff) as u8;
            idx += 1;
            bits -= 8;
            acc &= (1u32 << bits) - 1;
        }
    }
    let mut entropy = [0u8; 16];
    entropy.copy_from_slice(&out[..16]);
    let expected = recovery_checksum(&entropy, account.as_deref());
    if out[16..20] != expected {
        return Err(CryptoError::BadRecoveryCode(
            "recovery code checksum mismatch".into(),
        ));
    }
    Ok((entropy, account))
}

pub fn account_from_entropy(
    entropy: &[u8; RECOVERY_ENTROPY_LEN],
    account: Option<&str>,
) -> Result<AccountKeys, CryptoError> {
    if let Some(acc) = account {
        if !is_account_id(acc) {
            return Err(CryptoError::InvalidKey("not an account id".into()));
        }
    }
    let salt = if account.is_some() {
        RECOVERY_SALT_V1
    } else {
        RECOVERY_SALT_V0
    };
    let sign_info = match account {
        Some(acc) => format!("account-sign:{acc}"),
        None => "account-sign".to_owned(),
    };
    let box_info = match account {
        Some(acc) => format!("account-box:{acc}"),
        None => "account-box".to_owned(),
    };
    let root_seed: [u8; 32] = hkdf_sha256(entropy, salt, sign_info.as_bytes(), 32)?
        .try_into()
        .unwrap();
    let rbox_secret: [u8; 32] = hkdf_sha256(entropy, salt, box_info.as_bytes(), 32)?
        .try_into()
        .unwrap();
    let root_public = ed25519_public_key(&root_seed);
    let rbox_public = x25519_public_key(&rbox_secret);
    let resolved_account = account
        .map(str::to_owned)
        .unwrap_or_else(|| account_id_of(&root_public));
    Ok(AccountKeys {
        account: resolved_account,
        recovery_version: account.map(|_| 1),
        root_seed,
        root_public,
        rbox_secret,
        rbox_public,
    })
}

pub fn device_from_secrets(
    role: DeviceRole,
    sign_seed: [u8; 32],
    box_secret: [u8; 32],
) -> DeviceIdentity {
    let sign_public = ed25519_public_key(&sign_seed);
    let box_public = x25519_public_key(&box_secret);
    let device = device_id_of(&sign_public);
    DeviceIdentity {
        device,
        role,
        sign_seed,
        sign_public,
        box_secret,
        box_public,
    }
}

pub fn create_device(role: DeviceRole) -> DeviceIdentity {
    device_from_secrets(role, random_bytes::<32>(), random_bytes::<32>())
}

pub fn export_device(identity: &DeviceIdentity) -> StoredDevice {
    StoredDevice {
        v: PROTOCOL_VERSION,
        t: "device_key".to_owned(),
        device: identity.device.clone(),
        role: identity.role,
        sign: b64u(&identity.sign_seed),
        box_key: b64u(&identity.box_secret),
    }
}

pub fn import_device(stored: &StoredDevice) -> Result<DeviceIdentity, CryptoError> {
    if stored.v != PROTOCOL_VERSION || stored.t != "device_key" {
        return Err(CryptoError::InvalidKey("not a stored device key".into()));
    }
    if !is_device_id(&stored.device) {
        return Err(CryptoError::InvalidKey("malformed device id".into()));
    }
    let sign_seed = from_b64u_fixed::<32>(&stored.sign)?;
    let box_secret = from_b64u_fixed::<32>(&stored.box_key)?;
    let identity = device_from_secrets(stored.role, sign_seed, box_secret);
    if identity.device != stored.device {
        return Err(CryptoError::InvalidKey(
            "stored device key does not match its id".into(),
        ));
    }
    Ok(identity)
}

// ---------------------------------------------------------------------------
// Signing, Digests, Record Hash (§3.1, §5.1, §11)
// ---------------------------------------------------------------------------

pub fn genesis_hash() -> [u8; 32] {
    [0u8; 32]
}

/// `sha256(JCS(header) || ct)` using pre-canonicalized header bytes.
#[inline]
pub fn signing_digest_jcs(jcs: &[u8], ct: Option<&[u8]>) -> [u8; 32] {
    match ct {
        Some(ciphertext) => sha256_parts(&[jcs, ciphertext]),
        None => sha256_parts(&[jcs]),
    }
}

/// `sha256(JCS(header) || ct)` — digest signed by every Bosun envelope.
pub fn signing_digest<T: Serialize>(header: &T, ct: Option<&[u8]>) -> Result<[u8; 32], CryptoError> {
    let jcs = canonical_bytes(header)?;
    Ok(signing_digest_jcs(&jcs, ct))
}

/// `sha256(JCS(header) || ct || sig)` using pre-canonicalized header bytes.
#[inline]
pub fn record_hash_jcs(jcs: &[u8], ct: &[u8], sig: &[u8; 64]) -> [u8; 32] {
    sha256_parts(&[jcs, ct, sig])
}

/// `sha256(JCS(header) || ct || sig)` — hash chain anchor of a persisted record.
pub fn record_hash<T: Serialize>(
    header: &T,
    ct: &[u8],
    sig: &[u8; 64],
) -> Result<[u8; 32], CryptoError> {
    let jcs = canonical_bytes(header)?;
    Ok(record_hash_jcs(&jcs, ct, sig))
}

pub fn ed25519_sign(seed: &[u8; 32], message: &[u8]) -> [u8; 64] {
    use std::cell::RefCell;
    // Keyed by SHA-256(seed) so raw private seeds are never stored as cache keys or compared with `==`.
    thread_local! {
        static SIGNING_KEY_CACHE: RefCell<Vec<([u8; 32], SigningKey)>> = const { RefCell::new(Vec::new()) };
    }
    let digest = sha256_parts(&[seed]);
    SIGNING_KEY_CACHE.with(|cache| {
        let mut guard = cache.borrow_mut();
        if let Some((_, key)) = guard.iter().find(|(k, _)| k == &digest) {
            return key.sign(message).to_bytes();
        }
        let key = SigningKey::from_bytes(seed);
        let sig = key.sign(message).to_bytes();
        if guard.len() >= 8 {
            guard.remove(0);
        }
        guard.push((digest, key));
        sig
    })
}

#[inline]
fn is_canonical_ed25519_y(bytes: &[u8; 32]) -> bool {
    !((bytes[31] & 0x7f) == 0x7f && bytes[0] >= 0xed && bytes[1..31].iter().all(|&b| b == 0xff))
}

/// Strict RFC 8032 Ed25519 verification matching `@bosun/crypto` (`zip215: false`).
pub fn ed25519_verify(public_key: &[u8; 32], message: &[u8], signature: &[u8; 64]) -> bool {
    if !is_canonical_ed25519_y(public_key) {
        return false;
    }
    let Ok(r_bytes): Result<&[u8; 32], _> = signature[..32].try_into() else {
        return false;
    };
    if !is_canonical_ed25519_y(r_bytes) {
        return false;
    }
    let Ok(vk) = VerifyingKey::from_bytes(public_key) else {
        return false;
    };
    let sig = Signature::from_bytes(signature);
    vk.verify_strict(message, &sig).is_ok()
}

// ---------------------------------------------------------------------------
// libsodium Sealed Box (`crypto_box_seal`) & AEAD Primitives
// ---------------------------------------------------------------------------

fn sealed_box_nonce(ephemeral_pub: &[u8; 32], recipient_pub: &[u8; 32]) -> [u8; 24] {
    use blake2::digest::Update;
    let mut hasher = Blake2bVar::new(24).expect("24 is a valid BLAKE2b output size");
    Update::update(&mut hasher, ephemeral_pub);
    Update::update(&mut hasher, recipient_pub);
    let mut nonce = [0u8; 24];
    hasher.finalize_variable(&mut nonce).expect("24-byte output");
    nonce
}

/// Deterministic libsodium `crypto_box_seal` matching `packages/crypto/src/sealed-box.ts`.
pub fn seal_box_with_ephemeral_key(
    recipient_public_key: &[u8; 32],
    plaintext: &[u8],
    ephemeral_secret_key: &[u8; 32],
) -> Result<Vec<u8>, CryptoError> {
    let eph_sk = BoxSecretKey::from(*ephemeral_secret_key);
    let eph_pk_bytes = *eph_sk.public_key().as_bytes();
    let recip_pk = BoxPublicKey::from(*recipient_public_key);
    let sbox = SalsaBox::new(&recip_pk, &eph_sk);
    let nonce = sealed_box_nonce(&eph_pk_bytes, recipient_public_key);
    let ct = sbox
        .encrypt((&nonce).into(), plaintext)
        .map_err(|_| CryptoError::DecryptFailed)?;
    let mut out = Vec::with_capacity(32 + ct.len());
    out.extend_from_slice(&eph_pk_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Seals plaintext to `recipient_public_key` using libsodium `crypto_box_seal` format.
pub fn seal_box(recipient_public_key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let eph = random_bytes::<32>();
    seal_box_with_ephemeral_key(recipient_public_key, plaintext, &eph)
}

/// Opens a libsodium sealed box using `recipient_secret_key`.
pub fn open_sealed_box(
    recipient_secret_key: &[u8; 32],
    sealed: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    if sealed.len() < 48 {
        return Err(CryptoError::DecryptFailed);
    }
    let sk = BoxSecretKey::from(*recipient_secret_key);
    sk.unseal(sealed).map_err(|_| CryptoError::DecryptFailed)
}

/// XChaCha20-Poly1305 AEAD seal (32-byte key, 24-byte nonce, optional AAD). Returns `ct || tag`.
pub fn xchacha20poly1305_seal(
    key: &[u8; 32],
    nonce: &[u8; 24],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .encrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| CryptoError::DecryptFailed)
}

/// XChaCha20-Poly1305 AEAD open (32-byte key, 24-byte nonce, optional AAD).
pub fn xchacha20poly1305_open(
    key: &[u8; 32],
    nonce: &[u8; 24],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| CryptoError::DecryptFailed)
}

/// IETF ChaCha20-Poly1305 AEAD seal (32-byte key, 12-byte nonce, AAD).
pub fn chacha20poly1305_seal(
    key: &[u8; 32],
    nonce: &[u8; 12],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key.into());
    cipher
        .encrypt(nonce.into(), Payload { msg: plaintext, aad })
        .map_err(|_| CryptoError::DecryptFailed)
}

pub fn chacha20poly1305_open(
    key: &[u8; 32],
    nonce: &[u8; 12],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(nonce.into(), Payload { msg: ciphertext, aad })
        .map_err(|_| CryptoError::DecryptFailed)
}

// ---------------------------------------------------------------------------
// High-Level Bosun Wire Envelopes (Discovery, Command, Record, Frame, Relay Auth)
// ---------------------------------------------------------------------------

pub fn build_discovery<T: Serialize>(
    account: &str,
    author: &DeviceIdentity,
    seq: u64,
    key_id: &str,
    account_key: &[u8; 32],
    inventory: &T,
    nonce: Option<[u8; 24]>,
) -> Result<DiscoveryEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = DiscoveryHeader {
        v: PROTOCOL_VERSION,
        t: "disc".to_owned(),
        account: account.to_owned(),
        author: author.device.clone(),
        seq,
        key: key_id.to_owned(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(inventory)?;
    let ct = xchacha20poly1305_seal(account_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&author.sign_seed, &digest);
    Ok(DiscoveryEnvelope {
        v: header.v,
        t: header.t,
        account: header.account,
        author: header.author,
        seq: header.seq,
        key: header.key,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_discovery<T: for<'de> Deserialize<'de>>(
    envelope: &DiscoveryEnvelope,
    author_sign_pub: &[u8; 32],
    account_key: &[u8; 32],
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "disc" {
        return Err(CryptoError::InvalidEnvelope("not a v0 discovery envelope".into()));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(author_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(account_key, &nonce, &ct, &aad)?;
    Ok(serde_json::from_slice(&plain)?)
}

pub fn build_command<T: Serialize>(
    from: &DeviceIdentity,
    to: &str,
    recipient_box_pub: &[u8; 32],
    id: &str,
    body: &T,
    nonce: Option<[u8; 24]>,
    ephemeral_secret: Option<[u8; 32]>,
) -> Result<CommandEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = CommandHeader {
        v: PROTOCOL_VERSION,
        t: "cmd".to_owned(),
        to: to.to_owned(),
        from: from.device.clone(),
        id: id.to_owned(),
        nonce: b64u(&nonce),
    };
    let plain = canonical_bytes(body)?;
    let ct = match ephemeral_secret {
        Some(eph) => seal_box_with_ephemeral_key(recipient_box_pub, &plain, &eph)?,
        None => seal_box(recipient_box_pub, &plain)?,
    };
    let digest = signing_digest(&header, Some(&ct))?;
    let sig = ed25519_sign(&from.sign_seed, &digest);
    Ok(CommandEnvelope {
        v: header.v,
        t: header.t,
        to: header.to,
        from: header.from,
        id: header.id,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_command<T: for<'de> Deserialize<'de>>(
    envelope: &CommandEnvelope,
    sender_sign_pub: &[u8; 32],
    recipient: &DeviceIdentity,
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "cmd" {
        return Err(CryptoError::InvalidEnvelope("not a v0 command envelope".into()));
    }
    if envelope.to != recipient.device {
        return Err(CryptoError::InvalidEnvelope(format!(
            "command addressed to {}, not {}",
            envelope.to, recipient.device
        )));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let digest = signing_digest(&header, Some(&ct))?;
    if !ed25519_verify(sender_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let plain = open_sealed_box(&recipient.box_secret, &ct)?;
    Ok(serde_json::from_slice(&plain)?)
}

pub fn build_record<T: Serialize>(
    thread: &str,
    epoch: u64,
    seq: u64,
    prev: &[u8; 32],
    body: &T,
    key_id: &str,
    thread_key: &[u8; 32],
    writer: &DeviceIdentity,
    nonce: Option<[u8; 24]>,
) -> Result<(RecordEnvelope, [u8; 32]), CryptoError> {
    if seq < 1 {
        return Err(CryptoError::InvalidEnvelope("seq starts at 1".into()));
    }
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = RecordHeader {
        v: PROTOCOL_VERSION,
        t: "rec".to_owned(),
        thread: thread.to_owned(),
        epoch,
        seq,
        key: key_id.to_owned(),
        prev: b64u(prev),
        author: writer.device.clone(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(body)?;
    let ct = xchacha20poly1305_seal(thread_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&writer.sign_seed, &digest);
    let hash = record_hash_jcs(&aad, &ct, &sig);
    let env = RecordEnvelope {
        v: header.v,
        t: header.t,
        thread: header.thread,
        epoch: header.epoch,
        seq: header.seq,
        key: header.key,
        prev: header.prev,
        author: header.author,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    };
    Ok((env, hash))
}

pub fn open_record<T: for<'de> Deserialize<'de>>(
    envelope: &RecordEnvelope,
    writer_sign_pub: &[u8; 32],
    thread_key: &[u8; 32],
) -> Result<(T, [u8; 32]), CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "rec" {
        return Err(CryptoError::InvalidEnvelope("not a v0 record envelope".into()));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(writer_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(thread_key, &nonce, &ct, &aad)?;
    let hash = record_hash_jcs(&aad, &ct, &sig);
    Ok((serde_json::from_slice(&plain)?, hash))
}

pub fn build_frame<T: Serialize>(
    thread: &str,
    key_id: &str,
    thread_key: &[u8; 32],
    author: &DeviceIdentity,
    body: &T,
    nonce: Option<[u8; 24]>,
) -> Result<FrameEnvelope, CryptoError> {
    let nonce = nonce.unwrap_or_else(random_bytes::<24>);
    let header = FrameHeader {
        v: PROTOCOL_VERSION,
        t: "frm".to_owned(),
        thread: thread.to_owned(),
        author: author.device.clone(),
        key: key_id.to_owned(),
        nonce: b64u(&nonce),
    };
    let aad = canonical_bytes(&header)?;
    let plain = canonical_bytes(body)?;
    let ct = xchacha20poly1305_seal(thread_key, &nonce, &plain, &aad)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    let sig = ed25519_sign(&author.sign_seed, &digest);
    Ok(FrameEnvelope {
        v: header.v,
        t: header.t,
        thread: header.thread,
        author: header.author,
        key: header.key,
        nonce: header.nonce,
        ct: b64u(&ct),
        sig: b64u(&sig),
    })
}

pub fn open_frame<T: for<'de> Deserialize<'de>>(
    envelope: &FrameEnvelope,
    author_sign_pub: &[u8; 32],
    thread_key: &[u8; 32],
) -> Result<T, CryptoError> {
    if envelope.v != PROTOCOL_VERSION || envelope.t != "frm" {
        return Err(CryptoError::InvalidEnvelope("not a v0 frame envelope".into()));
    }
    let header = envelope.header();
    let ct = from_b64u(&envelope.ct)?;
    let sig = from_b64u_fixed::<64>(&envelope.sig)?;
    let aad = canonical_bytes(&header)?;
    let digest = signing_digest_jcs(&aad, Some(&ct));
    if !ed25519_verify(author_sign_pub, &digest, &sig) {
        return Err(CryptoError::BadSignature);
    }
    let nonce = from_b64u_fixed::<24>(&envelope.nonce)?;
    let plain = xchacha20poly1305_open(thread_key, &nonce, &ct, &aad)?;
    Ok(serde_json::from_slice(&plain)?)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayAuthChallenge {
    pub nonce: String,
    pub relay: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayAuthMessage {
    pub v: u8,
    pub t: String,
    pub sig: String,
}

/// Protocol §11.10 relay device authentication digest.
pub fn relay_auth_digest(
    account: &str,
    device: &str,
    challenge: &RelayAuthChallenge,
) -> Result<[u8; 32], CryptoError> {
    #[derive(Serialize)]
    struct AuthStatement<'a> {
        v: u8,
        t: &'static str,
        relay: &'a str,
        account: &'a str,
        device: &'a str,
        mode: &'static str,
        nonce: &'a str,
        at: i64,
    }
    let bytes = canonical_bytes(&AuthStatement {
        v: PROTOCOL_VERSION,
        t: "relay_auth",
        relay: &challenge.relay,
        account,
        device,
        mode: "device",
        nonce: &challenge.nonce,
        at: challenge.at,
    })?;
    Ok(sha256_parts(&[&bytes]))
}

pub fn relay_auth_response(
    account: &str,
    device: &DeviceIdentity,
    challenge: &RelayAuthChallenge,
) -> Result<RelayAuthMessage, CryptoError> {
    let _ = from_b64u_fixed::<32>(&challenge.nonce)?;
    let digest = relay_auth_digest(account, &device.device, challenge)?;
    let sig = ed25519_sign(&device.sign_seed, &digest);
    Ok(RelayAuthMessage {
        v: PROTOCOL_VERSION,
        t: "auth".to_owned(),
        sig: b64u(&sig),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Real cross-language test vector generated directly by `@bosun/crypto`,
    /// `@bosun/identity`, and `@bosun/protocol` under Bun!
    #[test]
    fn cross_language_vector_matches_bosun_identity_byte_for_byte() {
        let entropy = [0x42u8; 16];
        let code = recovery_code_of(&entropy, None).unwrap();
        assert_eq!(code, "8914-4GJ2-8914-4GJ2-8914-4GJ2-8A30-XB21");

        let (parsed_entropy, parsed_acc) = parse_recovery_code(&code).unwrap();
        assert_eq!(parsed_entropy, entropy);
        assert!(parsed_acc.is_none());

        let acc = account_from_entropy(&entropy, None).unwrap();
        assert_eq!(acc.account, "acc_3uxtsdietc2wdvs2p3s27sleh3");
        assert_eq!(
            b64u(&acc.root_public),
            "UnNgiz8SVkWn3N6RvFfEYX0XaQiOhE1N-1PgllRgD4o"
        );
        assert_eq!(
            b64u(&acc.rbox_public),
            "-4eDnG2TUJYN2HqeWGD4S_O-0yFY45zxTq65fptAuEM"
        );

        let dev = device_from_secrets(DeviceRole::Machine, [0x11u8; 32], [0x22u8; 32]);
        assert_eq!(dev.device, "dev_cc5gqlek2e2rhfy6rnliqgvlrp");
        assert_eq!(
            b64u(&dev.sign_public),
            "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc"
        );
        assert_eq!(
            b64u(&dev.box_public),
            "D6poTtKIZ7l_Smot7l34zpdOdrcBjj8iocTPJnhXDyA"
        );

        let peer = device_from_secrets(DeviceRole::Client, [0x33u8; 32], [0x44u8; 32]);
        assert_eq!(peer.device, "dev_nshymb635byhpjrkfgim4b6zjk");
        assert_eq!(
            b64u(&peer.sign_public),
            "F8t5-ytBIPKx7GXkGY1uCLKOgT_rAeSkAIObheGAgM4"
        );
        assert_eq!(
            b64u(&peer.box_public),
            "_y7kVgHsG2cxDHeQQEWFrmlzMe7hwfjPJBlzHB__Pms"
        );

        // Sealed box (libsodium crypto_box_seal) exact byte match!
        let sealed = seal_box_with_ephemeral_key(
            &peer.box_public,
            b"hello bosun sealed box",
            &[0x55u8; 32],
        )
        .unwrap();
        assert_eq!(
            b64u(&sealed),
            "OKtmS9hvd9fma92a4HkpE6lP2LM6EmACfktGwfSITGeCauZzLr_Fn52mmRm_aJWbqI10eJv2X1raBUPba9YByMlniIR4fw"
        );
        let opened_sealed = open_sealed_box(&peer.box_secret, &sealed).unwrap();
        assert_eq!(opened_sealed, b"hello bosun sealed box");

        // Thread ID and key commitment exact match!
        let thread_nonce = b64u(&[0x66u8; 16]);
        assert_eq!(thread_nonce, "ZmZmZmZmZmZmZmZmZmZmZg");
        let thread_id = thread_id_of(&acc.account, &dev.device, &thread_nonce).unwrap();
        assert_eq!(thread_id, "thr_kb7ymiu3wcpu7zizcejwmk7jzm");

        let sym_key = [0x77u8; 32];
        assert_eq!(
            key_commit(&sym_key),
            "rO-1B-aYeZfwuQg7-PmPbK7DF8DTy_Jz9qbFtoukF2E"
        );

        // Discovery envelope exact byte match & roundtrip decode!
        let nonce24 = [0x88u8; 24];
        let inv = json!({
            "name": "workstation",
            "at": 1734000000000i64,
            "runtimes": [{ "id": "agy", "version": "1.5.25", "loggedIn": true }]
        });
        let disc = build_discovery(&acc.account, &dev, 1, "k1", &sym_key, &inv, Some(nonce24))
            .unwrap();
        assert_eq!(
            disc.ct,
            "7j_TWU1osjqx5nv_PrIVmJRcSwXm0qL74-t20os_PwGVY05McAonZsPHOScgkww8WHJwqhrvAEQkYCdSPIC_2K0zjvAvO1baSTFc-2SB4EeeT3YSacgDv7qDzPVAvDV5bCDVbRkJBVA53--gE-qdtXqTHi1tUQ"
        );
        assert_eq!(
            disc.sig,
            "djH9PyVVA4jVVWvexcUs16MXMQY6aH41wiHafu-Xoo4LMohvxxePoUk8lqB_3u2ycDFr6Cm37-t0CgOmM2AQAg"
        );
        let decoded_inv: Value = open_discovery(&disc, &dev.sign_public, &sym_key).unwrap();
        assert_eq!(decoded_inv, inv);

        // Record envelope & record hash exact byte match!
        let rec_body = json!({
            "item": "itm_1",
            "kind": "user_message",
            "ts": 1734000000000i64,
            "status": "completed",
            "data": { "text": "hi" }
        });
        let (rec, rec_hash) = build_record(
            &thread_id,
            0,
            1,
            &genesis_hash(),
            &rec_body,
            "k1",
            &sym_key,
            &dev,
            Some(nonce24),
        )
        .unwrap();
        assert_eq!(
            rec.ct,
            "7j_WTBszoTf58D-qdvYHkoYEEgu5kOH_8qwh0sZyJB6LSB4aNUciLYGBaWhskhY0T14_9TLnQ0olYDFSLpOnjvRiwKVqP1zTcDMbtXWXtw6QGXNVIYpd4-CRxudBojBnbiWKGIaNJJjdfQ4j4le33ADRuw"
        );
        assert_eq!(
            rec.sig,
            "muvHe89yVboKvx1XPNq0vSalny5LxhYl3H2qTFjpkrL_bxG64EYsnpl-7plLu5iV1PpSjQ7p6DkIZsf3-q33DA"
        );
        assert_eq!(
            b64u(&rec_hash),
            "VkWoynZbHycsOqUz5AIW6TsZ37bbS87aEf9g4g3WneE"
        );
        let (opened_rec, opened_hash): (Value, [u8; 32]) =
            open_record(&rec, &dev.sign_public, &sym_key).unwrap();
        assert_eq!(opened_rec, rec_body);
        assert_eq!(opened_hash, rec_hash);

        // Frame envelope exact byte match!
        let frm_body = json!({
            "kind": "text_delta",
            "delta": "hello",
            "at": 1734000000000i64,
            "fctr": { "boot": b64u(&[0x99u8; 16]), "n": 0 }
        });
        let frm = build_frame(&thread_id, "k1", &sym_key, &dev, &frm_body, Some(nonce24)).unwrap();
        assert_eq!(
            frm.ct,
            "7j_TWU1osjqx5nv_PrIVmJRcSwXm2Kb68qhuyt44KAaKeA0UOwMqMJ3HcSlshQo-SSNosizOT3ctGHAqML2roOxLj8UlBl7kbQ5c7TKdtxiCECxVcNIEtPab1KMU6nQIOnCbZCVWOx9zE35VaYz8-kCX2mTk_Vc"
        );
        assert_eq!(
            frm.sig,
            "0CKGKctQ-GJan-gdrdHyDdahoBPimRd_iphHnS7kTB7te1ORTSvedfdn75Vy3WMGfKgRI3Bm_rax9KAsOnEyAg"
        );
        let opened_frm: Value = open_frame(&frm, &dev.sign_public, &sym_key).unwrap();
        assert_eq!(opened_frm, frm_body);

        // Command envelope exact byte match!
        let cmd_body = json!({
            "op": "send",
            "thread": thread_id,
            "text": "hello from client",
            "ckpt": { "seq": 1, "hash": b64u(&[0xabu8; 32]) }
        });
        let cmd = build_command(
            &peer,
            &dev.device,
            &dev.box_public,
            "cmd_test_1",
            &cmd_body,
            Some(nonce24),
            Some([0x55u8; 32]),
        )
        .unwrap();
        assert_eq!(
            cmd.ct,
            "OKtmS9hvd9fma92a4HkpE6lP2LM6EmACfktGwfSITGfq1NkHLtCRYQGKgn8Lec1tbipvZL1ZRGG28Aw1PdmeakJWoVSfgB445MXfoyErRnG9v_lFSAKEOPbGsb6nf7f1tlGE1KRLlSyreYyJSkgZODwWhrxR0lnKHKfMnRTxTMzZbhj--gsWk4iDiGOi8qsQioZewJ9gVBzdelkzUMbAIyURA5Slqn229Kb06cC0bHoY0GUc8Yk8gcKpXn2FwwwzzSAbkq4GRWc"
        );
        assert_eq!(
            cmd.sig,
            "5LUXqTvhaGjMIzbfz_XvLKgArnSdskj_MNpqtZXwqFB-77sD6BhA6i7BlbHNu5HexdvpE3X4xRFXa0ZkE64cDQ"
        );
        let opened_cmd: Value = open_command(&cmd, &peer.sign_public, &dev).unwrap();
        assert_eq!(opened_cmd, cmd_body);

        // Relay auth digest & derived command IDs exact match!
        let auth_digest = relay_auth_digest(
            &acc.account,
            &dev.device,
            &RelayAuthChallenge {
                nonce: b64u(&[0xaau8; 32]),
                relay: "https://relay.bosun.test".to_owned(),
                at: 1734000000000,
            },
        )
        .unwrap();
        assert_eq!(
            b64u(&auth_digest),
            "Pz3fwVVQAycm6UZDBuAbNbq5zhvokDOvbsY_PwGoxk8"
        );
        assert_eq!(
            user_message_item_id(&peer.device, &dev.device, "cmd_1").unwrap(),
            "msg_wzcgjtgfpo47cblgpv54w4xost"
        );
        assert_eq!(
            result_command_id(&peer.device, &dev.device, "cmd_1").unwrap(),
            "res_dedzyafs32nib7fkq4ho3kbyhs"
        );
    }

    #[test]
    fn tampered_envelope_header_fails_signature_and_aead() {
        let dev = create_device(DeviceRole::Machine);
        let key = random_bytes::<32>();
        let (mut rec, _) = build_record(
            "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            0,
            1,
            &genesis_hash(),
            &json!({"item": "i1", "kind": "user_message", "ts": 1, "status": "completed", "data": {}}),
            "k1",
            &key,
            &dev,
            None,
        )
        .unwrap();
        rec.seq = 2; // Tampered cleartext header
        assert!(matches!(
            open_record::<Value>(&rec, &dev.sign_public, &key),
            Err(CryptoError::BadSignature)
        ));
    }

    #[test]
    fn stored_device_export_import_roundtrip() {
        let dev = create_device(DeviceRole::Machine);
        let stored = export_device(&dev);
        let json = serde_json::to_string(&stored).unwrap();
        let parsed: StoredDevice = serde_json::from_str(&json).unwrap();
        let restored = import_device(&parsed).unwrap();
        assert_eq!(restored, dev);
    }

    #[test]
    fn recovery_v1_and_canonical_base64url_and_chacha_aead() {
        // v1 rotated recovery code roundtrip + typo rejection
        let acc_id = "acc_3uxtsdietc2wdvs2p3s27sleh3";
        let entropy = [0x9au8; 16];
        let code = recovery_code_of(&entropy, Some(acc_id)).unwrap();
        assert!(code.starts_with("B1-3uxtsdietc2wdvs2p3s27sleh3-"));
        let (parsed_e, parsed_acc) = parse_recovery_code(&code).unwrap();
        assert_eq!(parsed_e, entropy);
        assert_eq!(parsed_acc.as_deref(), Some(acc_id));

        // Flip last char -> checksum mismatch
        let mut bad = code.clone();
        bad.pop();
        bad.push(if code.ends_with('Z') { '0' } else { 'Z' });
        assert!(matches!(
            parse_recovery_code(&bad),
            Err(CryptoError::BadRecoveryCode(_))
        ));

        // Canonical base64url rejects padded & non-canonical strings
        assert!(from_b64u("AAAA==").is_err());
        assert!(from_b64u("AB").is_err()); // non-zero trailing bits

        // IETF ChaCha20-Poly1305 AEAD + AAD integrity
        let key = random_bytes::<32>();
        let nonce = random_bytes::<12>();
        let ct = chacha20poly1305_seal(&key, &nonce, b"secret payload", b"aad-v0").unwrap();
        assert_eq!(
            chacha20poly1305_open(&key, &nonce, &ct, b"aad-v0").unwrap(),
            b"secret payload"
        );
        assert!(chacha20poly1305_open(&key, &nonce, &ct, b"wrong-aad").is_err());

        // Relay auth response signature verifies strictly
        let dev = create_device(DeviceRole::Machine);
        let challenge = RelayAuthChallenge {
            nonce: b64u(&random_bytes::<32>()),
            relay: "https://relay.bosun.test".into(),
            at: 1_734_000_000_000,
        };
        let auth = relay_auth_response(acc_id, &dev, &challenge).unwrap();
        let digest = relay_auth_digest(acc_id, &dev.device, &challenge).unwrap();
        let sig = from_b64u_fixed::<64>(&auth.sig).unwrap();
        assert!(ed25519_verify(&dev.sign_public, &digest, &sig));
    }
}
