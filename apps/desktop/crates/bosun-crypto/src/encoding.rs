//! Canonical base64url, RFC 4648 base32 IDs, key commitments, and Crockford base32 recovery codes.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Serialize;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::{
    CryptoError, canonical_bytes, ed25519_public_key, hkdf_sha256, sha256_parts, x25519_public_key,
};

const RFC4648_LOWER: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_BODY_LEN: usize = 26; // 130 bits of SHA-256
pub const RECOVERY_ENTROPY_LEN: usize = 16;
const RECOVERY_CHECK_LEN: usize = 4;
const RECOVERY_SALT_V0: &[u8] = b"bosun/recovery/v0";
const RECOVERY_SALT_V1: &[u8] = b"bosun/recovery/v1";
const PROTOCOL_VERSION: u8 = 0;

/// Derived root Ed25519 & recovery-box X25519 keys for an account.
#[derive(Debug, Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct AccountKeys {
    #[zeroize(skip)]
    pub account: String,
    #[zeroize(skip)]
    pub recovery_version: Option<u8>,
    pub root_seed: [u8; 32],
    #[zeroize(skip)]
    pub root_public: [u8; 32],
    pub rbox_secret: [u8; 32],
    #[zeroize(skip)]
    pub rbox_public: [u8; 32],
}

/// Canonical unpadded base64url encoding (protocol §2).
pub fn b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Decodes canonical unpadded base64url, rejecting padding and non-canonical trailing bits.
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

/// Decodes canonical unpadded base64url into a fixed-size byte array.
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
    bytes
        .try_into()
        .map_err(|v: Vec<u8>| CryptoError::InvalidLength {
            expected: N,
            actual: v.len(),
        })
}

/// RFC 4648 lowercase base32 without padding.
pub fn base32_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 8).div_ceil(5));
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

pub fn is_account_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("acc_") else {
        return false;
    };
    rest.len() == ID_BODY_LEN
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_device_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("dev_") else {
        return false;
    };
    rest.len() == ID_BODY_LEN
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_thread_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("thr_") else {
        return false;
    };
    rest.len() == ID_BODY_LEN
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_project_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("prj_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 60
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

pub fn is_slot_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("slt_") else {
        return false;
    };
    rest.len() == ID_BODY_LEN
        && rest
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'2'..=b'7'))
}

pub fn is_wire_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub fn is_blob_id(s: &str) -> bool {
    s.len() == 43 && from_b64u_fixed::<32>(s).is_ok()
}

/// Validates key ids within one scope (`^k[1-9][0-9]{0,8}$`, protocol §11.3).
pub fn is_key_id(s: &str) -> bool {
    let Some(rest) = s.strip_prefix('k') else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 9
        && rest.as_bytes()[0].is_ascii_digit()
        && rest.as_bytes()[0] != b'0'
        && rest.bytes().all(|b| b.is_ascii_digit())
}

pub fn key_number(s: &str) -> Option<u64> {
    if !is_key_id(s) {
        return None;
    }
    s[1..].parse::<u64>().ok()
}

pub fn key_id_of(n: u64) -> Result<String, CryptoError> {
    if n == 0 || n > 999_999_999 {
        return Err(CryptoError::InvalidKey("key number out of range".into()));
    }
    Ok(format!("k{n}"))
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

fn derived_command_id(
    prefix: &str,
    domain: &str,
    from: &str,
    to: &str,
    id: &str,
) -> Result<String, CryptoError> {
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
// Crockford Base32 Recovery Codes & Account Derivation (§11.1)
// ---------------------------------------------------------------------------

fn recovery_checksum(
    entropy: &[u8; RECOVERY_ENTROPY_LEN],
    account: Option<&str>,
) -> [u8; RECOVERY_CHECK_LEN] {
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
    if let Some(acc) = account
        && !is_account_id(acc)
    {
        return Err(CryptoError::BadRecoveryCode("not an account id".into()));
    }
    let check = recovery_checksum(entropy, account);
    let mut payload = [0u8; 20];
    payload[..16].copy_from_slice(entropy);
    payload[16..20].copy_from_slice(&check);
    let raw = crockford_encode_20(&payload);
    let groups: Vec<&str> = raw
        .as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).expect("ASCII Crockford"))
        .collect();
    let joined = groups.join("-");
    Ok(match account {
        Some(acc) => format!("B1-{}-{joined}", &acc[4..]),
        None => joined,
    })
}

pub fn parse_recovery_code(
    code: &str,
) -> Result<([u8; RECOVERY_ENTROPY_LEN], Option<String>), CryptoError> {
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
    if let Some(acc) = account
        && !is_account_id(acc)
    {
        return Err(CryptoError::InvalidKey("not an account id".into()));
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
        .expect("32-byte HKDF output");
    let rbox_secret: [u8; 32] = hkdf_sha256(entropy, salt, box_info.as_bytes(), 32)?
        .try_into()
        .expect("32-byte HKDF output");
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
