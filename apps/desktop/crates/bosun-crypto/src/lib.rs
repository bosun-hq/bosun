//! Wire-compatible E2E cryptography matching `@bosun/crypto`.
//!
//! - Canonical unpadded base64url & RFC 4648 lowercase base32 IDs & Crockford base32 recovery codes
//! - Strict RFC 8032 Ed25519 signing and verification (rejecting non-canonical `y >= p` and small-order points)
//! - X25519 keygen & shared secret (rejecting non-contributory low-order points), HKDF-SHA256, HMAC-SHA256
//! - Libsodium `crypto_box_seal` / `crypto_box_seal_open` (BLAKE2b-192 nonce + XSalsa20-Poly1305)
//! - XChaCha20-Poly1305 AEAD & IETF ChaCha20-Poly1305 AEAD
//! - RFC 8785 JSON Canonicalization Scheme (JCS), record signing hash & record chain hash
//! - BSB0 encrypted chunked blob format

pub mod blob;
pub mod canonical;
pub mod encoding;
pub mod pairing;
pub mod primitives;

pub use blob::{
    BLOB_CHUNK_BYTES, BlobReference, MAX_BLOB_PLAINTEXT_BYTES, MAX_S3_PREFIX_BYTES,
    MAX_STORAGE_ID_LENGTH, blob_ciphertext_bytes, generate_storage_id, is_storage_id,
    is_user_s3_storage_id, is_valid_s3_prefix, normalize_s3_prefix, open_blob, s3_object_dir,
    s3_object_key, seal_blob, seal_blob_with_key,
};
pub use canonical::{canonical_bytes, canonicalize, canonicalize_value};
pub use encoding::{
    AccountKeys, RECOVERY_ENTROPY_LEN, account_from_entropy, account_id_of, b64u, base32_encode,
    command_digest, device_id_of, from_b64u, from_b64u_fixed, is_account_id, is_blob_id,
    is_device_id, is_key_id, is_project_id, is_slot_id, is_thread_id, is_wire_id, key_commit,
    key_id_of, key_number, parse_recovery_code, recovery_code_of, result_command_id, thread_id_of,
    user_message_item_id,
};
pub use pairing::{
    CPaceExchange, CPaceRole, PairChannel, PairChannelRole, cpace_generator, pair_sas,
    pair_share_commitment, pairing_session_id, start_cpace, start_cpace_with_scalar,
};
pub use primitives::{
    chacha20poly1305_open, chacha20poly1305_seal, clear_crypto_caches, ed25519_public_key,
    ed25519_sign, ed25519_verify, genesis_hash, hkdf_sha256, hmac_sha256, matches_previous_hash,
    open_sealed_box, random_bytes, record_hash, record_hash_jcs, record_signing_hash, seal_box,
    seal_box_with_ephemeral_key, sha256, sha256_parts, signing_digest, signing_digest_jcs,
    x25519_public_key, x25519_shared_secret, x25519_shared_secret_unchecked,
    xchacha20poly1305_open, xchacha20poly1305_seal,
};

use thiserror::Error;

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
    #[error("invalid blob: {0}")]
    InvalidBlob(String),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
}
