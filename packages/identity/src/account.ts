// Account root key, recovery code and device keys (BOS-201, protocol §11.1).
import { ed25519PublicKey, hkdfSha256, sha256, x25519PublicKey } from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { accountIdOf, deviceIdOf, isAccountId, isDeviceId } from "./ids.ts";
import { fail, isObj, randomBytes } from "./wire.ts";

export type Role = "client" | "machine";
export const ROLES: readonly Role[] = ["client", "machine"];

/**
 * The account root. `root` signs device-list entries only at genesis and when a device is added by recovery;
 * `rbox` is the account recovery encryption key that thread and account keys are escrowed to (§11.3). Both are
 * derived from the recovery code, so a client does not need to keep them after genesis.
 */
export interface AccountKeys {
  account: string;
  recoveryVersion?: 1;
  root: { seed: Uint8Array; publicKey: Uint8Array };
  rbox: { secretKey: Uint8Array; publicKey: Uint8Array };
}

/** A device's own keys. Persist with `exportDevice` in the platform secure store; never send `seed`/`secretKey`. */
export interface DeviceIdentity {
  device: string;
  role: Role;
  sign: { seed: Uint8Array; publicKey: Uint8Array };
  box: { secretKey: Uint8Array; publicKey: Uint8Array };
}

// ---- recovery code ----

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ENTROPY = 16; // 128 bits
const CHECK = 4;
const utf8 = new TextEncoder();
const SALT = utf8.encode("bosun/recovery/v0");
const ROTATION_SALT = utf8.encode("bosun/recovery/v1");

function checksum(entropy: Uint8Array, account?: string): Uint8Array {
  const domain = account ? "bosun/recovery-check/v1" + account : "bosun/recovery-check/v0";
  return sha256(utf8.encode(domain), entropy).subarray(0, CHECK);
}

function crockford(bytes: Uint8Array): string {
  let out = "", acc = 0, bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { out += CROCKFORD[(acc >>> (bits - 5)) & 31]; bits -= 5; }
    acc &= (1 << bits) - 1;
  }
  return out; // 20 bytes = 160 bits = exactly 32 symbols
}

/** Formats 16 bytes of entropy as `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` (Crockford base32, 32-bit checksum). */
export function recoveryCodeOf(entropy: Uint8Array, account?: string): string {
  if (entropy.length !== ENTROPY) throw new RangeError("recovery entropy is 16 bytes");
  if (account !== undefined && !isAccountId(account)) return fail("not an account id");
  const payload = new Uint8Array(ENTROPY + CHECK);
  payload.set(entropy);
  payload.set(checksum(entropy, account), ENTROPY);
  try {
    const groups = crockford(payload).match(/.{4}/g)!.join("-");
    return account === undefined ? groups : "B1-" + account.slice(4) + "-" + groups;
  } finally {
    payload.fill(0);
  }
}

function decodeRecoveryPayload(payload: string, account?: string): Uint8Array {
  const symbols = payload.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
  if (symbols.length !== 32) throw new ProtocolError("bad_recovery_code", "a recovery code has 32 characters");
  const out = new Uint8Array(ENTROPY + CHECK);
  try {
    let acc = 0, bits = 0, i = 0;
    for (const ch of symbols) {
      const v = CROCKFORD.indexOf(ch);
      if (v < 0) throw new ProtocolError("bad_recovery_code", "the recovery code contains an invalid character");
      acc = (acc << 5) | v; bits += 5;
      if (bits >= 8) { out[i++] = (acc >>> (bits - 8)) & 255; bits -= 8; acc &= (1 << bits) - 1; }
    }
    const entropy = out.subarray(0, ENTROPY);
    const check = checksum(entropy, account);
    for (let k = 0; k < CHECK; k++) {
      if (out[ENTROPY + k] !== check[k]) throw new ProtocolError("bad_recovery_code", "the recovery code checksum does not match (typo?)");
    }
    return entropy.slice();
  } finally {
    out.fill(0);
  }
}

function readRecoveryCode(code: string): { entropy: Uint8Array; account?: string } {
  const trimmed = code.trim();
  const version = /^[Bb]([0-9])-/.exec(trimmed);
  if (!version) return { entropy: decodeRecoveryPayload(trimmed) };
  if (version[1] !== "1") return fail("recovery code version is unsupported", "recovery_upgrade_required");
  const account = "acc_" + trimmed.slice(3, 29);
  if (!isAccountId(account) || trimmed[29] !== "-") return fail("the recovery code account suffix is malformed", "bad_recovery_code");
  return { account, entropy: decodeRecoveryPayload(trimmed.slice(30), account) };
}

/** Parses the Crockford payload. Use restoreAccount to retain a replacement code's pinned account and KDF. */
export function parseRecoveryCode(code: string): Uint8Array {
  return readRecoveryCode(code).entropy;
}

/** Derives the account keys from recovery entropy (HKDF-SHA256, §11.1). Deterministic. */
export function accountFromEntropy(entropy: Uint8Array, account?: string): AccountKeys {
  if (entropy.length !== ENTROPY) throw new RangeError("recovery entropy is 16 bytes");
  if (account !== undefined && !isAccountId(account)) return fail("not an account id");
  const derive = (info: string) => hkdfSha256(entropy, account ? ROTATION_SALT : SALT, utf8.encode(account ? info + ":" + account : info), 32);
  const seed = derive("account-sign");
  const secretKey = derive("account-box");
  const publicKey = ed25519PublicKey(seed);
  return {
    account: account ?? accountIdOf(publicKey),
    ...(account && { recoveryVersion: 1 as const }),
    root: { seed, publicKey },
    rbox: { secretKey, publicKey: x25519PublicKey(secretKey) },
  };
}

/** A new account: fresh entropy, its recovery code (shown once to the person) and the derived keys. */
export function createAccount(): { recoveryCode: string; keys: AccountKeys } {
  const entropy = randomBytes(ENTROPY);
  try {
    return { recoveryCode: recoveryCodeOf(entropy), keys: accountFromEntropy(entropy) };
  } finally {
    entropy.fill(0);
  }
}

/** New device-derived recovery keys for the same genesis account (§11.10.1). */
export function createRecoveryReplacement(account: string): { recoveryCode: string; keys: AccountKeys } {
  const entropy = randomBytes(ENTROPY);
  try {
    return { recoveryCode: recoveryCodeOf(entropy, account), keys: accountFromEntropy(entropy, account) };
  } finally {
    entropy.fill(0);
  }
}

/** Restores the account keys on a fresh device from the person's recovery code. */
export function restoreAccount(recoveryCode: string, expectedAccount?: string): AccountKeys {
  const { entropy, account } = readRecoveryCode(recoveryCode);
  try {
    if (account && expectedAccount !== undefined && expectedAccount !== account) return fail("the code belongs to another account", "wrong_account");
    const keys = accountFromEntropy(entropy, account);
    if (expectedAccount !== undefined && keys.account !== expectedAccount) {
      keys.root.seed.fill(0);
      keys.rbox.secretKey.fill(0);
      return fail("the code belongs to another account", "wrong_account");
    }
    return keys;
  } finally {
    entropy.fill(0);
  }
}

// ---- device keys ----

/** Builds a device identity from its two 32-byte secrets (tests and import). */
export function deviceFromSecrets(role: Role, signSeed: Uint8Array, boxSecret: Uint8Array): DeviceIdentity {
  if (!ROLES.includes(role)) throw new TypeError(`unknown role ${role}`);
  if (signSeed.length !== 32 || boxSecret.length !== 32) throw new RangeError("device secrets are 32 bytes");
  const publicKey = ed25519PublicKey(signSeed);
  return {
    device: deviceIdOf(publicKey), role,
    sign: { seed: signSeed.slice(), publicKey },
    box: { secretKey: boxSecret.slice(), publicKey: x25519PublicKey(boxSecret) },
  };
}

/** Fresh device keys: Ed25519 for signing, X25519 for sealed boxes (§11.1). */
export function createDevice(role: Role): DeviceIdentity {
  return deviceFromSecrets(role, randomBytes(32), randomBytes(32));
}

/** Serialized form for the platform secure store (Keychain / Secret Service / bosund key file). */
export interface StoredDevice { v: 0; t: "device_key"; device: string; role: Role; sign: string; box: string }

export function exportDevice(identity: DeviceIdentity): StoredDevice {
  return { v: 0, t: "device_key", device: identity.device, role: identity.role, sign: b64u(identity.sign.seed), box: b64u(identity.box.secretKey) };
}

export function importDevice(stored: unknown): DeviceIdentity {
  if (!isObj(stored) || stored.v !== 0 || stored.t !== "device_key") return fail("not a stored device key");
  const role = stored.role as Role;
  if (!ROLES.includes(role) || typeof stored.sign !== "string" || typeof stored.box !== "string" || !isDeviceId(stored.device)) {
    return fail("stored device key is malformed");
  }
  const identity = deviceFromSecrets(role, fromB64u(stored.sign), fromB64u(stored.box));
  if (identity.device !== stored.device) fail("stored device key does not match its id");
  return identity;
}
