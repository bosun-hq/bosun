# Bosun crypto

`@bosun/crypto` is a synchronous TypeScript workspace package for Bun. It uses
the Noble ciphers, curves and hashes packages. Application inputs and outputs
are `Uint8Array` unless otherwise stated.

- **X25519** uses raw 32-byte secret and public keys. Apply a KDF to its raw
  shared secret before using it as an application key.
- **Ed25519** signs with a 32-byte seed and produces a 64-byte signature.
  Verification uses strict RFC 8032 encodings.
- **XChaCha20-Poly1305** uses a 32-byte key and a fresh 24-byte nonce.
  `xchacha20poly1305Seal` returns ciphertext followed by its 16-byte tag.
  Supply the same associated data when opening. Failed authentication throws.
- **HKDF-SHA256** takes input key material, salt, info and the output length in
  bytes. Use an empty array when salt or info is empty.
- **Sealed boxes** use the libsodium `crypto_box_seal` format: a 32-byte
  ephemeral public key followed by the NaCl box (tag, then ciphertext).
  The nonce is BLAKE2b with a 24-byte output over the ephemeral and recipient
  public keys, in that order. `sealBox` generates the ephemeral key using
  the runtime CSPRNG. The sealed box protects the plaintext for the
  recipient. Use the protocol envelope signature to authenticate the sender.
  [Libsodium sealed boxes](https://doc.libsodium.org/public-key_cryptography/sealed_boxes)
- **Canonical JSON** follows RFC 8785. `canonicalize` returns a string and
  `canonicalBytes` returns its UTF-8 bytes. Pass a parsed JSON value. The
  parser must reject duplicate members in signed wire input before
  canonicalization. Encode values that require more than IEEE-754 precision as
  strings at the protocol boundary. [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)
- **Record signatures and hash chain** take the cleartext header, excluding
  `ct` and `sig`. `recordSigningHash` hashes
  `JCS(header) || ciphertext`; sign that digest using ordinary Ed25519.
  `recordHash` hashes `JCS(header) || ciphertext || signature`.
  The two suffixes are decoded bytes. Use `genesisHash()` for the first
  record of epoch 0 and chain later epochs to the previous accepted head.
  `matchesPreviousHash` compares the decoded `prev` against the expected
  hash. The protocol layer owns sequence checks and epoch transitions.

## Shared vectors

Run `bun test packages/crypto` from the repository root. The checked-in
`vectors.json` records hex bytes unless a field belongs to the wire header,
where hashes and nonces are unpadded base64url. `inputJson` in a JCS vector is
the JSON text to parse. `canonical` and `canonicalHeader` are the exact
expected strings before UTF-8 encoding.

X25519, Ed25519 and HKDF use standard RFC vectors. The XChaCha20-Poly1305
and sealed-box vectors were generated using independent libsodium 1.0.22.
For the deterministic sealed-box fixture, derive the listed public keys,
compute the BLAKE2b nonce and call `crypto_box_easy` with the listed
ephemeral secret key. Prepend the ephemeral public key and open using
`crypto_box_seal_open`. Production callers use `sealBox` with fresh
randomness. The chain fixture uses Python SHA-256 and libsodium signatures.

## NSH client decision

Keep the Rust client crypto planned in #9. Standard WebCrypto does not
provide XChaCha20-Poly1305 or the libsodium sealed-box wire format. Even if
NSH supports individual operations such as Ed25519, X25519 and HKDF, its
WebCrypto interface cannot replace this suite. Rust should use the same
vectors and wire formats. Rust test execution is tracked under #9.
[Web Cryptography Level 2](https://www.w3.org/TR/webcrypto/)
