// Account and device ids (protocol §1, §11.1) and the base32 alphabets they use.
import { sha256 } from "@bosun/crypto";

const RFC4648 = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, no padding. */
export function base32(bytes: Uint8Array): string {
  let out = "", acc = 0, bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) { out += RFC4648[(acc >>> (bits - 5)) & 31]; bits -= 5; }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += RFC4648[(acc << (5 - bits)) & 31];
  return out;
}

const ID_BODY = 26; // 130 bits of SHA-256

/** `dev_` + base32(sha256(Ed25519 signing public key))[0:26]. */
export function deviceIdOf(signPublicKey: Uint8Array): string {
  if (signPublicKey.length !== 32) throw new RangeError("an Ed25519 public key is 32 bytes");
  return `dev_${base32(sha256(signPublicKey)).slice(0, ID_BODY)}`;
}

/** `acc_` + base32(sha256(account root Ed25519 public key))[0:26]. */
export function accountIdOf(rootPublicKey: Uint8Array): string {
  if (rootPublicKey.length !== 32) throw new RangeError("an Ed25519 public key is 32 bytes");
  return `acc_${base32(sha256(rootPublicKey)).slice(0, ID_BODY)}`;
}

const DEVICE = /^dev_[a-z2-7]{26}$/;
const ACCOUNT = /^acc_[a-z2-7]{26}$/;
export const isDeviceId = (v: unknown): v is string => typeof v === "string" && DEVICE.test(v);
export const isAccountId = (v: unknown): v is string => typeof v === "string" && ACCOUNT.test(v);

/** Key ids within one scope: `k1`, `k2`, … (§11.3). */
const KEY_ID = /^k[1-9][0-9]{0,8}$/;
export const isKeyId = (v: unknown): v is string => typeof v === "string" && KEY_ID.test(v);
export const keyNumber = (keyId: string): number => Number(keyId.slice(1));
export const keyIdOf = (n: number): string => {
  if (!Number.isSafeInteger(n) || n < 1 || n > 999_999_999) throw new RangeError("key number out of range");
  return `k${n}`;
};
