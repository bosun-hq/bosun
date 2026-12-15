import { hsalsa, xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { u32 } from "@noble/ciphers/utils.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import { getNativeCrypto, x25519PublicKey, x25519SharedSecret } from "./primitives.ts";

const sigma = u32(new TextEncoder().encode("expand 32-byte k"));
const zero = new Uint32Array(4);
const publicKeyBytes = 32;
const boxOverhead = publicKeyBytes + 16;

function boxKey(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  const shared = x25519SharedSecret(secretKey, peerPublicKey);
  const key = new Uint8Array(32);
  try {
    // libsodium crypto_box_beforenm uses HSalsa20 with a zero 16-byte input.
    hsalsa(sigma, u32(shared), zero, u32(key));
    return key;
  } finally {
    shared.fill(0);
  }
}

function boxNonce(ephemeralPublicKey: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
  return blake2b.create({ dkLen: 24 }).update(ephemeralPublicKey).update(recipientPublicKey).digest();
}

/** Internal deterministic entry point for fixed cross-language test vectors. */
export function sealBoxWithEphemeralKey(
  recipientPublicKey: Uint8Array, plaintext: Uint8Array, ephemeralSecretKey: Uint8Array,
): Uint8Array {
  const ephemeralPublicKey = x25519PublicKey(ephemeralSecretKey);
  const key = boxKey(ephemeralSecretKey, recipientPublicKey);
  try {
    const nonce = boxNonce(ephemeralPublicKey, recipientPublicKey);
    const ciphertext = xsalsa20poly1305(key, nonce).encrypt(plaintext);
    return concatBytes(ephemeralPublicKey, ciphertext);
  } finally {
    key.fill(0);
  }
}

/** libsodium crypto_box_seal wire format. Sender authenticity is provided separately. */
export function sealBox(recipientPublicKey: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const native = getNativeCrypto();
  if (native?.sealBox) return native.sealBox(recipientPublicKey, plaintext);
  const ephemeralSecret = randomBytes(32);
  try {
    return sealBoxWithEphemeralKey(recipientPublicKey, plaintext, ephemeralSecret);
  } finally {
    ephemeralSecret.fill(0);
  }
}

/** Opens a libsodium sealed box with the recipient's raw X25519 secret key. */
export function openSealedBox(recipientSecretKey: Uint8Array, sealed: Uint8Array): Uint8Array {
  if (sealed.length < boxOverhead) throw new RangeError("Sealed box is truncated");
  const native = getNativeCrypto();
  if (native?.openSealedBox) return native.openSealedBox(recipientSecretKey, sealed);
  const ephemeralPublicKey = sealed.subarray(0, publicKeyBytes);
  const recipientPublicKey = x25519PublicKey(recipientSecretKey);
  const key = boxKey(recipientSecretKey, ephemeralPublicKey);
  try {
    const nonce = boxNonce(ephemeralPublicKey, recipientPublicKey);
    return xsalsa20poly1305(key, nonce).decrypt(sealed.subarray(publicKeyBytes));
  } finally {
    key.fill(0);
  }
}
