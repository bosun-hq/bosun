import { chacha20poly1305, xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";

export function x25519PublicKey(secretKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secretKey);
}

/** Raw RFC 7748 shared secret. Derive application keys using a KDF. */
export function x25519SharedSecret(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  return x25519.getSharedSecret(secretKey, peerPublicKey);
}

/** The signing key input is a 32-byte Ed25519 seed. */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(seed);
}

export function ed25519Sign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, seed);
}

export function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  return ed25519.verify(signature, message, publicKey, { zip215: false });
}

/** Seal with a 32-byte key and a fresh 24-byte nonce. Returns ciphertext || tag. */
export function xchacha20poly1305Seal(
  key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array,
): Uint8Array {
  return xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/** Throws on authentication failure. */
export function xchacha20poly1305Open(
  key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad?: Uint8Array,
): Uint8Array {
  return xchacha20poly1305(key, nonce, aad).decrypt(ciphertext);
}

export function hkdfSha256(
  inputKeyMaterial: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number,
): Uint8Array {
  return hkdf(nobleSha256, inputKeyMaterial, salt, info, length);
}

export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  return hmac(nobleSha256, key, message);
}

export function sha256(...parts: Uint8Array[]): Uint8Array {
  const hash = nobleSha256.create();
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** IETF ChaCha20-Poly1305, interoperable with CryptoKit's 12-byte-nonce ChaChaPoly. */
export function chacha20poly1305Seal(
  key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array,
): Uint8Array {
  return chacha20poly1305(key, nonce, aad).encrypt(plaintext);
}

/** Memory-hard Argon2id KDF (RFC 9106) for zero-knowledge recovery passphrase wrapping. */
export function argon2idKey(
  passphrase: Uint8Array | string,
  salt: Uint8Array,
  opts: { m: number; t: number; p: number; dkLen?: number },
): Promise<Uint8Array> {
  if (salt.length < 16) throw new RangeError("Argon2id salt must be at least 16 bytes");
  const { m, t, p, dkLen = 32 } = opts;
  if (!Number.isSafeInteger(m) || m < 16_384 || m > 262_144) throw new RangeError("Argon2id memory cost out of bounds");
  if (!Number.isSafeInteger(t) || t < 2 || t > 10) throw new RangeError("Argon2id time cost out of bounds");
  if (!Number.isSafeInteger(p) || p < 1 || p > 4) throw new RangeError("Argon2id parallelism out of bounds");
  if (!Number.isSafeInteger(dkLen) || dkLen < 16 || dkLen > 64) throw new RangeError("Argon2id output length out of bounds");
  return argon2idAsync(passphrase, salt, { m, t, p, dkLen });
}
