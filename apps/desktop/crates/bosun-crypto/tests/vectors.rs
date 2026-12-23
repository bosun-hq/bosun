//! Golden vector parity tests against `packages/crypto/vectors.json` + BSB0 & recovery tests.

use bosun_crypto::*;
use serde_json::Value;

fn vectors() -> Value {
    let v: Value =
        serde_json::from_str(include_str!("../../../../../packages/crypto/vectors.json"))
            .expect("packages/crypto/vectors.json must parse");
    assert_eq!(v["version"], 1);
    v
}

fn s(val: &Value) -> &str {
    val.as_str().expect("vector field must be string")
}

fn hex_bytes(val: &Value) -> Vec<u8> {
    hex::decode(s(val)).expect("vector field must be valid hex")
}

fn hex_arr<const N: usize>(val: &Value) -> [u8; N] {
    hex_bytes(val)
        .try_into()
        .expect("vector field must match exact byte length")
}

fn flip_last(bytes: &[u8]) -> Vec<u8> {
    let mut out = bytes.to_vec();
    *out.last_mut().unwrap() ^= 1;
    out
}

#[test]
fn jcs_vectors_match_byte_for_byte() {
    let v = vectors();
    for case in v["jcs"].as_array().unwrap() {
        let input: Value = serde_json::from_str(s(&case["inputJson"])).unwrap();
        let actual = canonicalize_value(&input).unwrap();
        assert_eq!(actual, s(&case["canonical"]), "case {}", case["name"]);
        assert_eq!(
            canonical_bytes(&input).unwrap(),
            s(&case["canonical"]).as_bytes(),
            "bytes {}",
            case["name"]
        );
    }
}

#[test]
fn x25519_vector_matches_rfc7748() {
    let v = vectors();
    let case = &v["x25519"];
    let alice_sk = hex_arr::<32>(&case["alice"]["secretKey"]);
    let bob_sk = hex_arr::<32>(&case["bob"]["secretKey"]);
    let alice_pk = hex_arr::<32>(&case["alice"]["publicKey"]);
    let bob_pk = hex_arr::<32>(&case["bob"]["publicKey"]);
    let expected = hex_arr::<32>(&case["sharedSecret"]);

    assert_eq!(x25519_public_key(&alice_sk), alice_pk);
    assert_eq!(x25519_public_key(&bob_sk), bob_pk);
    assert_eq!(x25519_shared_secret(&alice_sk, &bob_pk).unwrap(), expected);
    assert_eq!(x25519_shared_secret(&bob_sk, &alice_pk).unwrap(), expected);
    // Reject all-zero / low-order point
    assert!(x25519_shared_secret(&alice_sk, &[0u8; 32]).is_err());
}

#[test]
fn ed25519_vector_matches_rfc8032_and_strict_verification() {
    let v = vectors();
    let case = &v["ed25519"];
    let seed = hex_arr::<32>(&case["seed"]);
    let pk = hex_arr::<32>(&case["publicKey"]);
    let msg = hex_bytes(&case["message"]);
    let sig = hex_arr::<64>(&case["signature"]);

    assert_eq!(ed25519_public_key(&seed), pk);
    assert_eq!(ed25519_sign(&seed, &msg), sig);
    assert!(ed25519_verify(&pk, &msg, &sig));

    let mut bad_sig = sig;
    bad_sig[63] ^= 1;
    assert!(!ed25519_verify(&pk, &msg, &bad_sig));
    assert!(!ed25519_verify(&pk, &[1u8], &sig));

    // Reject non-canonical y = p + 1 in pk and R (matching zip215: false)
    let mut non_canonical = [0xffu8; 32];
    non_canonical[0] = 0xee;
    non_canonical[31] = 0x7f;
    let mut non_canon_sig = sig;
    non_canon_sig[..32].copy_from_slice(&non_canonical);
    assert!(!ed25519_verify(&non_canonical, &[], &non_canon_sig));
    assert!(!ed25519_verify(&pk, &msg, &non_canon_sig));

    // Reject small-order identity point in pk / R
    let mut small = [0u8; 32];
    small[0] = 1;
    let mut small_sig = sig;
    small_sig[..32].copy_from_slice(&small);
    assert!(!ed25519_verify(&small, &[], &small_sig));
    assert!(!ed25519_verify(&pk, &msg, &small_sig));

    clear_crypto_caches();
    assert!(ed25519_verify(&pk, &msg, &sig));
}

#[test]
fn xchacha20poly1305_vector_matches_libsodium() {
    let v = vectors();
    let case = &v["xchacha20poly1305"];
    let key = hex_arr::<32>(&case["key"]);
    let nonce = hex_arr::<24>(&case["nonce"]);
    let aad = hex_bytes(&case["aad"]);
    let pt = hex_bytes(&case["plaintext"]);
    let ct = hex_bytes(&case["ciphertext"]);

    assert_eq!(xchacha20poly1305_seal(&key, &nonce, &pt, &aad).unwrap(), ct);
    assert_eq!(xchacha20poly1305_open(&key, &nonce, &ct, &aad).unwrap(), pt);
    assert!(xchacha20poly1305_open(&key, &nonce, &ct, &flip_last(&aad)).is_err());
    assert!(xchacha20poly1305_open(&key, &nonce, &flip_last(&ct), &aad).is_err());
}

#[test]
fn hkdf_sha256_vector_matches_rfc5869() {
    let v = vectors();
    let case = &v["hkdfSha256"];
    let ikm = hex_bytes(&case["ikm"]);
    let salt = hex_bytes(&case["salt"]);
    let info = hex_bytes(&case["info"]);
    let len = case["length"].as_u64().unwrap() as usize;
    let expected = hex_bytes(&case["okm"]);
    assert_eq!(hkdf_sha256(&ikm, &salt, &info, len).unwrap(), expected);
}

#[test]
fn sealed_box_vector_matches_libsodium() {
    let v = vectors();
    let case = &v["sealedBox"];
    let recip_sk = hex_arr::<32>(&case["recipient"]["secretKey"]);
    let recip_pk = hex_arr::<32>(&case["recipient"]["publicKey"]);
    let eph_sk = hex_arr::<32>(&case["ephemeral"]["secretKey"]);
    let eph_pk = hex_arr::<32>(&case["ephemeral"]["publicKey"]);
    let pt = hex_bytes(&case["plaintext"]);
    let expected_sealed = hex_bytes(&case["sealed"]);

    assert_eq!(x25519_public_key(&recip_sk), recip_pk);
    assert_eq!(x25519_public_key(&eph_sk), eph_pk);
    let sealed = seal_box_with_ephemeral_key(&recip_pk, &pt, &eph_sk).unwrap();
    assert_eq!(sealed, expected_sealed);
    assert_eq!(open_sealed_box(&recip_sk, &sealed).unwrap(), pt);

    // Random ephemeral seal roundtrip + tamper rejection
    let fresh = seal_box(&recip_pk, &pt).unwrap();
    assert_ne!(fresh, expected_sealed);
    assert_eq!(open_sealed_box(&recip_sk, &fresh).unwrap(), pt);
    assert!(open_sealed_box(&recip_sk, &flip_last(&fresh)).is_err());
    assert!(open_sealed_box(&recip_sk, &fresh[..47]).is_err());
    assert!(seal_box(&[0u8; 32], &pt).is_err());
}

#[test]
fn record_hash_chain_vectors_match_across_epochs() {
    let v = vectors();
    let case = &v["hashChain"];
    let pk = hex_arr::<32>(&case["publicKey"]);
    let mut prev = genesis_hash();
    assert_eq!(prev, hex_arr::<32>(&case["genesisHash"]));

    for rec in case["records"].as_array().unwrap() {
        let header = &rec["header"];
        let ct = hex_bytes(&rec["ciphertext"]);
        let sig = hex_arr::<64>(&rec["signature"]);
        assert_eq!(canonicalize_value(header).unwrap(), s(&rec["canonicalHeader"]));

        let signing = record_signing_hash(header, &ct).unwrap();
        assert_eq!(signing, hex_arr::<32>(&rec["signingHash"]));
        assert!(ed25519_verify(&pk, &signing, &sig));

        let prev_in_header = from_b64u(s(&header["prev"])).unwrap();
        assert!(matches_previous_hash(&prev_in_header, &prev));
        assert!(!matches_previous_hash(&flip_last(&prev_in_header), &prev));

        prev = record_hash(header, &ct, &sig).unwrap();
        assert_eq!(prev, hex_arr::<32>(&rec["hash"]));
    }

    assert_eq!(
        hex::encode(sha256(b"abc")),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn bsb0_blob_roundtrip_multi_chunk_and_integrity() {
    // Empty blob (1 empty chunk)
    let (empty_ref, empty_ct) = seal_blob(b"").unwrap();
    assert_eq!(empty_ref.size, 0);
    assert_eq!(empty_ct.len(), blob_ciphertext_bytes(0).unwrap());
    assert_eq!(open_blob(&empty_ref, &empty_ct, false).unwrap(), b"");

    // Multi-chunk blob (> 2 * 64 KiB)
    let payload: Vec<u8> = (0..(BLOB_CHUNK_BYTES * 2 + 1234))
        .map(|i| (i % 251) as u8)
        .collect();
    let (blob_ref, ct) = seal_blob(&payload).unwrap();
    assert_eq!(blob_ref.size, payload.len());
    assert_eq!(ct.len(), blob_ciphertext_bytes(payload.len()).unwrap());
    assert!(is_blob_id(&blob_ref.blob));
    assert_eq!(open_blob(&blob_ref, &ct, false).unwrap(), payload);

    // Digest mismatch rejected
    let tampered = flip_last(&ct);
    assert!(open_blob(&blob_ref, &tampered, false).is_err());
    // Even with digest_verified=true, AEAD tag rejects tampering
    assert!(open_blob(&blob_ref, &tampered, true).is_err());

    // S3 object key determinism
    let k1 = s3_object_key("uploads/v0", &blob_ref.file_key, &blob_ref.blob).unwrap();
    let k2 = s3_object_key("uploads/v0/", &blob_ref.file_key, &blob_ref.blob).unwrap();
    assert_eq!(k1, k2);
    assert!(k1.starts_with("uploads/v0/"));
    assert!(normalize_s3_prefix("../escape").is_err());
}

#[test]
fn recovery_codes_and_chacha_and_hmac() {
    let entropy = [0x42u8; 16];
    let code_v0 = recovery_code_of(&entropy, None).unwrap();
    assert_eq!(code_v0, "8914-4GJ2-8914-4GJ2-8914-4GJ2-8A30-XB21");
    let (e0, a0) = parse_recovery_code(&code_v0).unwrap();
    assert_eq!(e0, entropy);
    assert!(a0.is_none());

    let acc = account_from_entropy(&entropy, None).unwrap();
    assert_eq!(acc.account, "acc_3uxtsdietc2wdvs2p3s27sleh3");

    let code_v1 = recovery_code_of(&[0x9au8; 16], Some(&acc.account)).unwrap();
    assert!(code_v1.starts_with("B1-3uxtsdietc2wdvs2p3s27sleh3-"));
    let (e1, a1) = parse_recovery_code(&code_v1).unwrap();
    assert_eq!(e1, [0x9au8; 16]);
    assert_eq!(a1.as_deref(), Some(acc.account.as_str()));

    let key = random_bytes::<32>();
    let nonce = random_bytes::<12>();
    let ct = chacha20poly1305_seal(&key, &nonce, b"bosun", b"aad").unwrap();
    assert_eq!(chacha20poly1305_open(&key, &nonce, &ct, b"aad").unwrap(), b"bosun");
    assert!(chacha20poly1305_open(&key, &nonce, &ct, b"wrong").is_err());

    let mac = hmac_sha256(b"key", b"message");
    assert_eq!(mac, hmac_sha256(b"key", b"message"));
    assert_ne!(mac, hmac_sha256(b"key2", b"message"));
}
