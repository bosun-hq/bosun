import { equalBytes } from "@noble/ciphers/utils.js";
import { canonicalBytes } from "./canonical.ts";
import { sha256 } from "./primitives.ts";

export function genesisHash(): Uint8Array {
  return new Uint8Array(32);
}

/** header excludes ct and sig; ciphertext is decoded wire bytes. */
export function recordSigningHash(header: unknown, ciphertext: Uint8Array): Uint8Array {
  return sha256(canonicalBytes(header), ciphertext);
}

/** SHA-256(JCS(header) || ciphertext || signature), with raw binary suffixes. */
export function recordHash(
  header: unknown, ciphertext: Uint8Array, signature: Uint8Array,
): Uint8Array {
  if (signature.length !== 64) throw new RangeError("An Ed25519 signature is 64 bytes");
  return sha256(canonicalBytes(header), ciphertext, signature);
}

/** Compares the decoded header prev against the expected predecessor's hash. */
export function matchesPreviousHash(prev: Uint8Array, expected: Uint8Array): boolean {
  return prev.length === 32 && expected.length === 32 && equalBytes(prev, expected);
}
