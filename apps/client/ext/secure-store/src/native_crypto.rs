//! Native Rust crypto bridge for NSH QuickJS (`bosun/native` -> `nativeCrypto`).
//!
//! Replaces pure-JS `@noble/*` operations on interpreted QuickJS with compiled SIMD/native
//! Rust implementations matching RFC 8032 (strict non-ZIP-215), RFC 7748, RFC 5869, and
//! libsodium `crypto_box_seal` / XChaCha20-Poly1305.

use chacha20poly1305::{
    ChaCha20Poly1305, XChaCha20Poly1305,
    aead::{Aead, KeyInit, Payload},
};
use crypto_box::{PublicKey as BoxPublicKey, SecretKey as BoxSecretKey};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use nsh_core::prelude::*;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};
use zeroize::Zeroizing;

const SIGNING_KEY_CACHE_MAX: usize = 32;
const HKDF_SHA256_MAX_LEN: usize = 255 * 32;

// Keyed by SHA-256(seed) (never raw plaintext seeds) so evicted keys do not linger as map keys.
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

#[inline]
fn is_canonical_ed25519_y(bytes: &[u8; 32]) -> bool {
    // Reject y >= p = 2^255 - 19 (little-endian, sign bit masked), matching @noble/curves zip215: false.
    !((bytes[31] & 0x7f) == 0x7f && bytes[0] >= 0xed && bytes[1..31].iter().all(|&b| b == 0xff))
}

fn arr32(bytes: &[u8], label: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| format!("{label} must be 32 bytes"))?;
    Ok(Zeroizing::new(arr))
}

#[module]
pub struct NativeCrypto;

#[module(name = "nativeCrypto")]
impl NativeCrypto {
    pub fn clear_caches() {
        let mut cache = signing_key_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.clear();
    }

    pub fn ed25519_public_key(seed: Vec<u8>) -> Result<Vec<u8>, String> {
        let seed_buf = Zeroizing::new(seed);
        let seed = arr32(&seed_buf, "seed")?;
        Ok(with_signing_key(&seed, |k| k.verifying_key().to_bytes().to_vec()))
    }

    pub fn ed25519_sign(seed: Vec<u8>, message: Vec<u8>) -> Result<Vec<u8>, String> {
        let seed_buf = Zeroizing::new(seed);
        let seed = arr32(&seed_buf, "seed")?;
        Ok(with_signing_key(&seed, |k| k.sign(&message).to_bytes().to_vec()))
    }

    /// Strict RFC 8032 verification (rejects small-order points & non-canonical y >= p, matching `zip215: false`).
    pub fn ed25519_verify(public_key: Vec<u8>, message: Vec<u8>, signature: Vec<u8>) -> bool {
        let Ok(pk_bytes): Result<[u8; 32], _> = public_key.try_into() else {
            return false;
        };
        if !is_canonical_ed25519_y(&pk_bytes) {
            return false;
        }
        let Ok(sig_bytes): Result<[u8; 64], _> = signature.try_into() else {
            return false;
        };
        let Ok(r_bytes): Result<[u8; 32], _> = sig_bytes[..32].try_into() else {
            return false;
        };
        if !is_canonical_ed25519_y(&r_bytes) {
            return false;
        }
        let Ok(vk) = VerifyingKey::from_bytes(&pk_bytes) else {
            return false;
        };
        let sig = Signature::from_bytes(&sig_bytes);
        vk.verify_strict(&message, &sig).is_ok()
    }

    pub fn x25519_public_key(secret_key: Vec<u8>) -> Result<Vec<u8>, String> {
        let secret_buf = Zeroizing::new(secret_key);
        let secret = StaticSecret::from(*arr32(&secret_buf, "secretKey")?);
        Ok(X25519PublicKey::from(&secret).to_bytes().to_vec())
    }

    pub fn x25519_shared_secret(
        secret_key: Vec<u8>,
        peer_public_key: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let secret_buf = Zeroizing::new(secret_key);
        let secret = StaticSecret::from(*arr32(&secret_buf, "secretKey")?);
        let peer = X25519PublicKey::from(*arr32(&peer_public_key, "peerPublicKey")?);
        let shared = secret.diffie_hellman(&peer);
        if !shared.was_contributory() {
            return Err("Invalid X25519 shared secret".into());
        }
        Ok(shared.as_bytes().to_vec())
    }

    pub fn xchacha20poly1305_seal(
        key: Vec<u8>,
        nonce: Vec<u8>,
        plaintext: Vec<u8>,
        aad: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, String> {
        let key_buf = Zeroizing::new(key);
        let key = arr32(&key_buf, "key")?;
        if nonce.len() != 24 {
            return Err("nonce must be 24 bytes".into());
        }
        let cipher = XChaCha20Poly1305::new((&*key).into());
        let aad_slice = aad.as_deref().unwrap_or(&[]);
        cipher
            .encrypt(
                nonce.as_slice().into(),
                Payload {
                    msg: &plaintext,
                    aad: aad_slice,
                },
            )
            .map_err(|_| "XChaCha20-Poly1305 seal failed".into())
    }

    pub fn xchacha20poly1305_open(
        key: Vec<u8>,
        nonce: Vec<u8>,
        ciphertext: Vec<u8>,
        aad: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, String> {
        let key_buf = Zeroizing::new(key);
        let key = arr32(&key_buf, "key")?;
        if nonce.len() != 24 {
            return Err("nonce must be 24 bytes".into());
        }
        let cipher = XChaCha20Poly1305::new((&*key).into());
        let aad_slice = aad.as_deref().unwrap_or(&[]);
        cipher
            .decrypt(
                nonce.as_slice().into(),
                Payload {
                    msg: &ciphertext,
                    aad: aad_slice,
                },
            )
            .map_err(|_| "XChaCha20-Poly1305 authentication failed".into())
    }

    pub fn chacha20poly1305_seal(
        key: Vec<u8>,
        nonce: Vec<u8>,
        plaintext: Vec<u8>,
        aad: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let key_buf = Zeroizing::new(key);
        let key = arr32(&key_buf, "key")?;
        if nonce.len() != 12 {
            return Err("nonce must be 12 bytes".into());
        }
        let cipher = ChaCha20Poly1305::new((&*key).into());
        cipher
            .encrypt(
                nonce.as_slice().into(),
                Payload {
                    msg: &plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| "ChaCha20-Poly1305 seal failed".into())
    }

    pub fn sha256(data: Vec<u8>) -> Vec<u8> {
        Sha256::digest(&data).to_vec()
    }

    pub fn hmac_sha256(key: Vec<u8>, message: Vec<u8>) -> Result<Vec<u8>, String> {
        let key_buf = Zeroizing::new(key);
        let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&key_buf)
            .map_err(|_| "HMAC key error".to_owned())?;
        mac.update(&message);
        Ok(mac.finalize().into_bytes().to_vec())
    }

    pub fn hkdf_sha256(
        ikm: Vec<u8>,
        salt: Vec<u8>,
        info: Vec<u8>,
        length: u32,
    ) -> Result<Vec<u8>, String> {
        let ikm_buf = Zeroizing::new(ikm);
        let len = length as usize;
        if len > HKDF_SHA256_MAX_LEN {
            return Err("HKDF expand length error".to_owned());
        }
        let hk = Hkdf::<Sha256>::new(Some(&salt), &ikm_buf);
        let mut okm = vec![0u8; len];
        hk.expand(&info, &mut okm)
            .map_err(|_| "HKDF expand length error".to_owned())?;
        Ok(okm)
    }

    pub fn seal_box(recipient_public_key: Vec<u8>, plaintext: Vec<u8>) -> Result<Vec<u8>, String> {
        let pk_arr = arr32(&recipient_public_key, "recipientPublicKey")?;
        // Reject X25519 low-order points (matching sealed-box.ts / x25519SharedSecret).
        let probe = StaticSecret::from([0x42u8; 32]).diffie_hellman(&X25519PublicKey::from(*pk_arr));
        if !probe.was_contributory() {
            return Err("Invalid X25519 shared secret".into());
        }
        let pk = BoxPublicKey::from(*pk_arr);
        let mut rng = rand_core::OsRng;
        pk.seal(&mut rng, plaintext.as_slice())
            .map_err(|_| "Sealed box encryption failed".into())
    }

    pub fn open_sealed_box(
        recipient_secret_key: Vec<u8>,
        sealed: Vec<u8>,
    ) -> Result<Vec<u8>, String> {
        let secret_buf = Zeroizing::new(recipient_secret_key);
        let sk_arr = arr32(&secret_buf, "recipientSecretKey")?;
        if sealed.len() < 48 {
            return Err("Sealed box decryption failed".into());
        }
        let eph_arr = arr32(&sealed[..32], "ephemeralPublicKey")?;
        let shared = StaticSecret::from(*sk_arr).diffie_hellman(&X25519PublicKey::from(*eph_arr));
        if !shared.was_contributory() {
            return Err("Invalid X25519 shared secret".into());
        }
        let sk = BoxSecretKey::from(*sk_arr);
        sk.unseal(&sealed)
            .map_err(|_| "Sealed box decryption failed".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_strict_ed25519() {
        let seed = vec![7u8; 32];
        let pk = NativeCrypto::ed25519_public_key(seed.clone()).unwrap();
        let msg = b"bosun native crypto test".to_vec();
        let sig = NativeCrypto::ed25519_sign(seed, msg.clone()).unwrap();
        assert!(NativeCrypto::ed25519_verify(pk.clone(), msg.clone(), sig.clone()));
        let mut bad = sig.clone();
        bad[0] ^= 1;
        assert!(!NativeCrypto::ed25519_verify(pk, msg, bad));

        // Reject small-order Ed25519 identity point
        let mut small = vec![0u8; 32];
        small[0] = 1;
        let mut small_sig = vec![0u8; 64];
        small_sig[0] = 1;
        assert!(!NativeCrypto::ed25519_verify(small, vec![], small_sig));

        // Reject non-canonical Ed25519 y = p + 1 encoding in both pk and R
        let mut non_canonical = vec![0xffu8; 32];
        non_canonical[0] = 0xee;
        non_canonical[31] = 0x7f;
        let mut non_canonical_sig = vec![0u8; 64];
        non_canonical_sig[..32].copy_from_slice(&non_canonical);
        assert!(!NativeCrypto::ed25519_verify(
            non_canonical.clone(),
            vec![],
            non_canonical_sig.clone(),
        ));
        assert!(!NativeCrypto::ed25519_verify(
            NativeCrypto::ed25519_public_key(vec![7u8; 32]).unwrap(),
            b"bosun native crypto test".to_vec(),
            non_canonical_sig,
        ));

        // Reject oversized HKDF output length without OOM allocation
        assert!(NativeCrypto::hkdf_sha256(vec![1u8; 32], vec![], vec![], (255 * 32 + 1) as u32).is_err());

        // X25519 roundtrip + reject all-zero peer
        let a_sec = vec![3u8; 32];
        let b_sec = vec![5u8; 32];
        let a_pub = NativeCrypto::x25519_public_key(a_sec.clone()).unwrap();
        let b_pub = NativeCrypto::x25519_public_key(b_sec.clone()).unwrap();
        assert_eq!(
            NativeCrypto::x25519_shared_secret(a_sec.clone(), b_pub).unwrap(),
            NativeCrypto::x25519_shared_secret(b_sec, a_pub).unwrap()
        );
        assert!(NativeCrypto::x25519_shared_secret(a_sec, vec![0u8; 32]).is_err());

        // XChaCha20-Poly1305 + sealed box roundtrip + low-order point rejection
        let key = vec![9u8; 32];
        let nonce = vec![11u8; 24];
        let pt = b"hello world".to_vec();
        let aad = b"aad".to_vec();
        let ct = NativeCrypto::xchacha20poly1305_seal(key.clone(), nonce.clone(), pt.clone(), Some(aad.clone())).unwrap();
        assert_eq!(NativeCrypto::xchacha20poly1305_open(key, nonce, ct, Some(aad)).unwrap(), pt);

        let rx_sec = vec![13u8; 32];
        let rx_pub = NativeCrypto::x25519_public_key(rx_sec.clone()).unwrap();
        assert!(NativeCrypto::seal_box(vec![0u8; 32], pt.clone()).is_err());
        let boxed = NativeCrypto::seal_box(rx_pub, pt.clone()).unwrap();
        assert_eq!(NativeCrypto::open_sealed_box(rx_sec.clone(), boxed.clone()).unwrap(), pt);
        let mut low_order_box = boxed;
        low_order_box[..32].fill(0);
        assert!(NativeCrypto::open_sealed_box(rx_sec, low_order_box).is_err());
        NativeCrypto::clear_caches();
    }
}
