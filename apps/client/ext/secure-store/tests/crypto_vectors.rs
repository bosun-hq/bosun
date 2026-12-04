use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use blake2::{Blake2b, Digest, digest::consts::U24};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use crypto_box::{SalsaBox, SecretKey};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use serde_json::Value;
use sha2::Sha256;
use x25519_dalek::{X25519_BASEPOINT_BYTES, x25519};

fn vectors() -> Value {
    let vectors: Value =
        serde_json::from_str(include_str!("../../../../../packages/crypto/vectors.json")).unwrap();
    assert_eq!(vectors["version"], 1);
    vectors
}

fn string(value: &Value) -> &str {
    value.as_str().expect("vector field must be a string")
}

fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(string(value)).expect("vector field must contain hex")
}

fn array<const N: usize>(value: &Value) -> [u8; N] {
    bytes(value)
        .try_into()
        .expect("vector field has the wrong length")
}

#[test]
fn canonical_json() {
    let vectors = vectors();
    for case in vectors["jcs"].as_array().unwrap() {
        let input: Value = serde_json::from_str(string(&case["inputJson"])).unwrap();
        let actual = serde_json_canonicalizer::to_string(&input).unwrap();
        assert_eq!(actual, string(&case["canonical"]), "{}", case["name"]);
    }
}

#[test]
fn x25519_exchange() {
    let vectors = vectors();
    let case = &vectors["x25519"];
    let alice_secret = array(&case["alice"]["secretKey"]);
    let bob_secret = array(&case["bob"]["secretKey"]);
    let alice_public = array(&case["alice"]["publicKey"]);
    let bob_public = array(&case["bob"]["publicKey"]);
    let expected = array(&case["sharedSecret"]);
    assert_eq!(x25519(alice_secret, X25519_BASEPOINT_BYTES), alice_public);
    assert_eq!(x25519(bob_secret, X25519_BASEPOINT_BYTES), bob_public);
    assert_eq!(x25519(alice_secret, bob_public), expected);
    assert_eq!(x25519(bob_secret, alice_public), expected);
}

#[test]
fn ed25519_signature() {
    let vectors = vectors();
    let case = &vectors["ed25519"];
    let key = SigningKey::from_bytes(&array(&case["seed"]));
    let message = bytes(&case["message"]);
    let signature = Signature::from_bytes(&array(&case["signature"]));
    assert_eq!(key.verifying_key().to_bytes(), array(&case["publicKey"]));
    assert_eq!(key.sign(&message), signature);
    key.verifying_key()
        .verify_strict(&message, &signature)
        .unwrap();
}

#[test]
fn xchacha20_poly1305() {
    let vectors = vectors();
    let case = &vectors["xchacha20poly1305"];
    let cipher = XChaCha20Poly1305::new(&array::<32>(&case["key"]).into());
    let nonce: XNonce = array::<24>(&case["nonce"]).into();
    let aad = bytes(&case["aad"]);
    let plaintext = bytes(&case["plaintext"]);
    let ciphertext = bytes(&case["ciphertext"]);
    assert_eq!(
        cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: &plaintext,
                    aad: &aad
                }
            )
            .unwrap(),
        ciphertext,
    );
    assert_eq!(
        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &ciphertext,
                    aad: &aad
                }
            )
            .unwrap(),
        plaintext,
    );
    assert!(
        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &ciphertext,
                    aad: b"wrong"
                }
            )
            .is_err()
    );
}

#[test]
fn hkdf_sha256() {
    let vectors = vectors();
    let case = &vectors["hkdfSha256"];
    let mut output = vec![0; case["length"].as_u64().unwrap() as usize];
    Hkdf::<Sha256>::new(Some(&bytes(&case["salt"])), &bytes(&case["ikm"]))
        .expand(&bytes(&case["info"]), &mut output)
        .unwrap();
    assert_eq!(output, bytes(&case["okm"]));
}

#[test]
fn libsodium_sealed_box() {
    let vectors = vectors();
    let case = &vectors["sealedBox"];
    let recipient = SecretKey::from(array::<32>(&case["recipient"]["secretKey"]));
    let ephemeral = SecretKey::from(array::<32>(&case["ephemeral"]["secretKey"]));
    let recipient_public = recipient.public_key();
    let ephemeral_public = ephemeral.public_key();
    assert_eq!(
        *recipient_public.as_bytes(),
        array(&case["recipient"]["publicKey"])
    );
    assert_eq!(
        *ephemeral_public.as_bytes(),
        array(&case["ephemeral"]["publicKey"])
    );

    let nonce = Blake2b::<U24>::new()
        .chain_update(ephemeral_public.as_bytes())
        .chain_update(recipient_public.as_bytes())
        .finalize();
    assert_eq!(nonce.as_slice(), bytes(&case["nonce"]));
    let message = bytes(&case["plaintext"]);
    let ciphertext = SalsaBox::new(&recipient_public, &ephemeral)
        .encrypt(&nonce, message.as_slice())
        .unwrap();
    let mut sealed = ephemeral_public.as_bytes().to_vec();
    sealed.extend(ciphertext);
    assert_eq!(sealed, bytes(&case["sealed"]));
    assert_eq!(recipient.unseal(&sealed).unwrap(), message);
}

#[test]
fn signed_hash_chain_across_epochs() {
    let vectors = vectors();
    let case = &vectors["hashChain"];
    let public_key = VerifyingKey::from_bytes(&array(&case["publicKey"])).unwrap();
    let mut previous = array::<32>(&case["genesisHash"]);
    assert_eq!(previous, [0; 32]);
    for record in case["records"].as_array().unwrap() {
        let header = serde_json_canonicalizer::to_string(&record["header"]).unwrap();
        let ciphertext = bytes(&record["ciphertext"]);
        let signature = array::<64>(&record["signature"]);
        assert_eq!(header, string(&record["canonicalHeader"]));
        assert_eq!(
            URL_SAFE_NO_PAD
                .decode(string(&record["header"]["prev"]))
                .unwrap(),
            previous
        );

        let hasher = Sha256::new()
            .chain_update(header.as_bytes())
            .chain_update(&ciphertext);
        let signing_hash: [u8; 32] = hasher.clone().finalize().into();
        assert_eq!(signing_hash, array(&record["signingHash"]));
        public_key
            .verify_strict(&signing_hash, &Signature::from_bytes(&signature))
            .unwrap();
        previous = hasher.chain_update(signature).finalize().into();
        assert_eq!(previous, array(&record["hash"]));
    }
}
