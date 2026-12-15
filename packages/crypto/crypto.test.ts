import { describe, expect, test } from "bun:test";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  canonicalBytes, canonicalize, clearCryptoCaches, ed25519PublicKey, ed25519Sign, ed25519Verify, genesisHash,
  hkdfSha256, matchesPreviousHash, openSealedBox, recordHash, recordSigningHash, sealBox, sha256,
  x25519PublicKey, x25519SharedSecret, xchacha20poly1305Open, xchacha20poly1305Seal,
} from "@bosun/crypto";
import { sealBoxWithEphemeralKey } from "./src/sealed-box.ts";
import vectors from "./vectors.json";

function changed(value: Uint8Array): Uint8Array {
  const result = value.slice();
  result[result.length - 1] = result[result.length - 1]! ^ 1;
  return result;
}

describe("RFC 8785 canonical JSON", () => {
  for (const vector of vectors.jcs) {
    test(vector.name, () => {
      const value: unknown = JSON.parse(vector.inputJson);
      expect(canonicalize(value)).toBe(vector.canonical);
      expect(canonicalBytes(value)).toEqual(new TextEncoder().encode(vector.canonical));
    });
  }

  test("rejects invalid JCS values instead of silently rewriting them", () => {
    for (const value of [NaN, Infinity, -Infinity, undefined, 1n, "\ud800", { "\udc00": 1 }, new Date(), Array(1)]) {
      expect(() => canonicalize(value)).toThrow(TypeError);
    }
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalize(cycle)).toThrow(TypeError);
  });
});

test("X25519 derives the RFC 7748 public keys and shared secret in both directions", () => {
  const { alice, bob, sharedSecret } = vectors.x25519;
  const aliceSecret = hexToBytes(alice.secretKey);
  const bobSecret = hexToBytes(bob.secretKey);
  expect(bytesToHex(x25519PublicKey(aliceSecret))).toBe(alice.publicKey);
  expect(bytesToHex(x25519PublicKey(bobSecret))).toBe(bob.publicKey);
  expect(bytesToHex(x25519SharedSecret(aliceSecret, hexToBytes(bob.publicKey)))).toBe(sharedSecret);
  expect(bytesToHex(x25519SharedSecret(bobSecret, hexToBytes(alice.publicKey)))).toBe(sharedSecret);
  expect(() => x25519SharedSecret(aliceSecret, new Uint8Array(32))).toThrow();
});

test("Ed25519 matches RFC 8032 and rejects changed signatures and messages", () => {
  const vector = vectors.ed25519;
  const seed = hexToBytes(vector.seed);
  const signature = hexToBytes(vector.signature);
  const message = hexToBytes(vector.message);
  const publicKey = hexToBytes(vector.publicKey);
  expect(bytesToHex(ed25519PublicKey(seed))).toBe(vector.publicKey);
  expect(bytesToHex(ed25519Sign(seed, message))).toBe(vector.signature);
  expect(ed25519Verify(publicKey, message, signature)).toBe(true);
  expect(ed25519Verify(publicKey, message, changed(signature))).toBe(false);
  expect(ed25519Verify(publicKey, new Uint8Array([1]), signature)).toBe(false);
  expect(ed25519Verify(publicKey, message, signature.subarray(1))).toBe(false);

  // Reject non-canonical y = p + 1 (0xee, 0xff..0xff, 0x7f) and small-order R / A (strict RFC 8032).
  const nonCanonicalY = new Uint8Array(32).fill(0xff);
  nonCanonicalY[0] = 0xee;
  nonCanonicalY[31] = 0x7f;
  const nonCanonicalSig = new Uint8Array(64);
  nonCanonicalSig.set(nonCanonicalY, 0);
  expect(ed25519Verify(nonCanonicalY, new Uint8Array(0), nonCanonicalSig)).toBe(false);
  const badRSig = signature.slice();
  badRSig.set(nonCanonicalY, 0);
  expect(ed25519Verify(publicKey, message, badRSig)).toBe(false);
  const smallOrderR = signature.slice();
  smallOrderR.fill(0, 0, 32);
  smallOrderR[0] = 1;
  expect(ed25519Verify(publicKey, message, smallOrderR)).toBe(false);

  clearCryptoCaches();
  expect(ed25519Verify(publicKey, message, signature)).toBe(true);
});

test("XChaCha20-Poly1305 matches libsodium and authenticates the AAD and ciphertext", () => {
  const vector = vectors.xchacha20poly1305;
  const key = hexToBytes(vector.key);
  const nonce = hexToBytes(vector.nonce);
  const aad = hexToBytes(vector.aad);
  const plaintext = hexToBytes(vector.plaintext);
  const ciphertext = hexToBytes(vector.ciphertext);
  expect(xchacha20poly1305Seal(key, nonce, plaintext, aad)).toEqual(ciphertext);
  expect(xchacha20poly1305Open(key, nonce, ciphertext, aad)).toEqual(plaintext);
  expect(() => xchacha20poly1305Open(key, nonce, ciphertext, changed(aad))).toThrow();
  expect(() => xchacha20poly1305Open(key, nonce, changed(ciphertext), aad)).toThrow();
});

test("HKDF-SHA256 matches RFC 5869", () => {
  const vector = vectors.hkdfSha256;
  const key = hkdfSha256(hexToBytes(vector.ikm), hexToBytes(vector.salt), hexToBytes(vector.info), vector.length);
  expect(bytesToHex(key)).toBe(vector.okm);
});

describe("libsodium sealed boxes", () => {
  const vector = vectors.sealedBox;
  const recipient = hexToBytes(vector.recipient.publicKey);
  const secret = hexToBytes(vector.recipient.secretKey);
  const message = hexToBytes(vector.plaintext);

  test("matches the fixed independent reference in both directions", () => {
    const fixture = hexToBytes(vector.sealed);
    expect(sealBoxWithEphemeralKey(recipient, message, hexToBytes(vector.ephemeral.secretKey))).toEqual(fixture);
    expect(openSealedBox(secret, fixture)).toEqual(message);
  });

  test("generates a fresh ephemeral key and rejects invalid boxes", () => {
    const sealed = sealBox(recipient, message);
    expect(sealed).not.toEqual(sealBox(recipient, message));
    expect(openSealedBox(secret, sealed)).toEqual(message);
    expect(() => openSealedBox(secret, changed(sealed))).toThrow();
    expect(() => openSealedBox(secret, sealed.subarray(0, 47))).toThrow();
    expect(() => openSealedBox(hexToBytes(vectors.x25519.alice.secretKey), sealed)).toThrow();
  });
});

test("SHA-256 record hashes use raw binary suffixes and link across epochs", () => {
  const { records, publicKey, genesisHash: genesis } = vectors.hashChain;
  let previous = genesisHash();
  expect(bytesToHex(previous)).toBe(genesis);
  for (const record of records) {
    const { header, canonicalHeader, signature, ciphertext } = record;
    const ct = hexToBytes(ciphertext);
    const sig = hexToBytes(signature);
    const signingHash = recordSigningHash(header, ct);
    expect(canonicalize(header)).toBe(canonicalHeader);
    expect(bytesToHex(signingHash)).toBe(record.signingHash);
    expect(ed25519Verify(hexToBytes(publicKey), signingHash, sig)).toBe(true);
    const prev = Uint8Array.fromBase64(header.prev, { alphabet: "base64url" });
    expect(matchesPreviousHash(prev, previous)).toBe(true);
    expect(matchesPreviousHash(prev, changed(previous))).toBe(false);
    expect(matchesPreviousHash(prev.subarray(1), previous)).toBe(false);
    previous = recordHash(header, ct, sig);
    expect(bytesToHex(previous)).toBe(record.hash);
    expect(recordHash(header, changed(ct), sig)).not.toEqual(previous);
    expect(recordHash(header, ct, changed(sig))).not.toEqual(previous);
  }
  expect(bytesToHex(sha256(new TextEncoder().encode("abc")))).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
