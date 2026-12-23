//! Core cryptographic primitives: SHA-256, HKDF, HMAC, strict Ed25519, X25519, sealed box, AEAD.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use blake2::Blake2bVar;
use blake2::digest::{Update, VariableOutput};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, XChaCha20Poly1305, XNonce};
use crypto_box::{PublicKey as BoxPublicKey, SalsaBox, SecretKey as BoxSecretKey};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::RngCore;
use rand::rngs::OsRng;
use serde::Serialize;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

use crate::{CryptoError, canonical_bytes};

const SIGNING_KEY_CACHE_MAX: usize = 32;
const HKDF_SHA256_MAX_LEN: usize = 255 * 32;

fn signing_key_cache() -> &'static Mutex<HashMap<[u8; 32], SigningKey>> {
    static CACHE: OnceLock<Mutex<HashMap<[u8; 32], SigningKey>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn with_signing_key<T>(seed: &[u8; 32], f: impl FnOnce(&SigningKey) -> T) -> T {
    let digest: [u8; 32] = Sha256::digest(seed).into();
    let mut cache = signing_key_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(key) = cache.get(&digest) {
        return f(key);
    }
    let key = SigningKey::from_bytes(seed);
    let out = f(&key);
    if cache.len() >= SIGNING_KEY_CACHE_MAX {
        cache.clear();
    }
    cache.insert(digest, key);
    out
}

/// Clears cached Ed25519 signing keys (call on sign-out / account reset).
pub fn clear_crypto_caches() {
    let mut cache = signing_key_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.clear();
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn sha256_parts(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        Digest::update(&mut hasher, part);
    }
    hasher.finalize().into()
}

pub fn hkdf_sha256(
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    len: usize,
) -> Result<Vec<u8>, CryptoError> {
    if len > HKDF_SHA256_MAX_LEN {
        return Err(CryptoError::InvalidLength {
            expected: HKDF_SHA256_MAX_LEN,
            actual: len,
        });
    }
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
    Mac::update(&mut mac, message);
    mac.finalize().into_bytes().into()
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    OsRng.fill_bytes(&mut out);
    out
}

// ---------------------------------------------------------------------------
// Ed25519 (strict RFC 8032, zip215: false)
// ---------------------------------------------------------------------------

pub fn ed25519_public_key(seed: &[u8; 32]) -> [u8; 32] {
    with_signing_key(seed, |k| k.verifying_key().to_bytes())
}

pub fn ed25519_sign(seed: &[u8; 32], message: &[u8]) -> [u8; 64] {
    with_signing_key(seed, |k| k.sign(message).to_bytes())
}

#[inline]
fn is_canonical_ed25519_y(bytes: &[u8; 32]) -> bool {
    // Reject y >= p = 2^255 - 19 (little-endian, sign bit masked), matching @noble/curves zip215: false.
    !((bytes[31] & 0x7f) == 0x7f && bytes[0] >= 0xed && bytes[1..31].iter().all(|&b| b == 0xff))
}

/// Strict RFC 8032 Ed25519 verification matching `@bosun/crypto` (`zip215: false`).
/// Rejects non-canonical `y >= p` encodings in both public key and `R`, as well as small-order points.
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
// X25519
// ---------------------------------------------------------------------------

pub fn x25519_public_key(secret: &[u8; 32]) -> [u8; 32] {
    let sk = X25519StaticSecret::from(*secret);
    X25519PublicKey::from(&sk).to_bytes()
}

/// Computes X25519 shared secret, rejecting non-contributory / all-zero outputs (low-order peer keys).
pub fn x25519_shared_secret(
    secret: &[u8; 32],
    peer_public: &[u8; 32],
) -> Result<[u8; 32], CryptoError> {
    let sk = X25519StaticSecret::from(*secret);
    let pk = X25519PublicKey::from(*peer_public);
    let shared = sk.diffie_hellman(&pk);
    if !shared.was_contributory() {
        return Err(CryptoError::InvalidKey(
            "non-contributory X25519 shared secret".into(),
        ));
    }
    Ok(shared.to_bytes())
}

/// Unchecked X25519 scalar multiplication (used for key-validation probes).
pub fn x25519_shared_secret_unchecked(secret: &[u8; 32], peer_public: &[u8; 32]) -> [u8; 32] {
    let sk = X25519StaticSecret::from(*secret);
    let pk = X25519PublicKey::from(*peer_public);
    sk.diffie_hellman(&pk).to_bytes()
}

// ---------------------------------------------------------------------------
// Libsodium Sealed Box (`crypto_box_seal`) & AEAD
// ---------------------------------------------------------------------------

fn sealed_box_nonce(ephemeral_pub: &[u8; 32], recipient_pub: &[u8; 32]) -> [u8; 24] {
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
    // Reject low-order recipient keys.
    let _ = x25519_shared_secret(ephemeral_secret_key, recipient_public_key)?;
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

/// Seals plaintext to `recipient_public_key` using libsodium `crypto_box_seal`.
pub fn seal_box(recipient_public_key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let eph = random_bytes::<32>();
    seal_box_with_ephemeral_key(recipient_public_key, plaintext, &eph)
}

/// Opens a libsodium sealed box using `recipient_secret_key`, rejecting low-order ephemeral keys.
pub fn open_sealed_box(
    recipient_secret_key: &[u8; 32],
    sealed: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    if sealed.len() < 48 {
        return Err(CryptoError::DecryptFailed);
    }
    let eph_pub: [u8; 32] = sealed[..32]
        .try_into()
        .map_err(|_| CryptoError::DecryptFailed)?;
    let _ = x25519_shared_secret(recipient_secret_key, &eph_pub)
        .map_err(|_| CryptoError::DecryptFailed)?;
    let sk = BoxSecretKey::from(*recipient_secret_key);
    sk.unseal(sealed).map_err(|_| CryptoError::DecryptFailed)
}

/// XChaCha20-Poly1305 AEAD seal (32-byte key, 24-byte nonce, AAD). Returns `ct || tag`.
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

/// XChaCha20-Poly1305 AEAD open (32-byte key, 24-byte nonce, AAD).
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
        .encrypt(
            nonce.into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| CryptoError::DecryptFailed)
}

/// IETF ChaCha20-Poly1305 AEAD open (32-byte key, 12-byte nonce, AAD).
pub fn chacha20poly1305_open(
    key: &[u8; 32],
    nonce: &[u8; 12],
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(
            nonce.into(),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| CryptoError::DecryptFailed)
}

// ---------------------------------------------------------------------------
// Record Signing Hash & Record Hash Chain (§3.1)
// ---------------------------------------------------------------------------

pub fn genesis_hash() -> [u8; 32] {
    [0u8; 32]
}

/// Constant-time comparison of two 32-byte chain hashes.
pub fn matches_previous_hash(prev: &[u8], expected: &[u8; 32]) -> bool {
    if prev.len() != 32 {
        return false;
    }
    let mut diff = 0u8;
    for (&a, &b) in prev.iter().zip(expected.iter()) {
        diff |= a ^ b;
    }
    diff == 0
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
pub fn signing_digest<T: Serialize>(
    header: &T,
    ct: Option<&[u8]>,
) -> Result<[u8; 32], CryptoError> {
    let jcs = canonical_bytes(header)?;
    Ok(signing_digest_jcs(&jcs, ct))
}

/// Alias matching `@bosun/crypto` `recordSigningHash(header, ct)`.
pub fn record_signing_hash<T: Serialize>(header: &T, ct: &[u8]) -> Result<[u8; 32], CryptoError> {
    signing_digest(header, Some(ct))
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
