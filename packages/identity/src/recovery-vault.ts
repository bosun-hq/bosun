// Zero-knowledge encrypted recovery vaults (passphrase Argon2id / WebAuthn PRF HKDF).
// Servers hold only opaque AEAD ciphertexts signed by an active client device.
import {
  argon2idKey, canonicalBytes, ed25519Sign, ed25519Verify, hkdfSha256,
  xchacha20poly1305Open, xchacha20poly1305Seal,
} from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { accountFromEntropy, parseRecoveryCode, recoveryCodeOf, restoreAccount, type DeviceIdentity } from "./account.ts";
import words from "./bip39-english.json" with { type: "json" };
import { type DeviceList, exactFields } from "./device-list.ts";
import { isAccountId, isDeviceId } from "./ids.ts";
import { isRecoveryGeneration } from "./recovery-history.ts";
import { fail, isObj, randomBytes, str } from "./wire.ts";

export const RECOVERY_VAULT_VERSION = 1 as const;
export const VAULT_ARGON2_DEFAULT = { m: 65_536, t: 3, p: 1 } as const;
const VAULT_PLAINTEXT_BYTES = 32; // [codeVersion(1B), entropy(16B), zeroPad(15B)]
const VAULT_CIPHERTEXT_BYTES = VAULT_PLAINTEXT_BYTES + 16; // + Poly1305 tag
const utf8 = new TextEncoder();

export type RecoveryVaultKdf =
  | { alg: "argon2id"; salt: string; m: number; t: number; p: number }
  | { alg: "webauthn-prf-hkdf"; credentialId: string; salt: string };

export interface RecoveryVaultEnvelope {
  v: 1;
  account: string;
  slot: string;
  generation: number;
  rev: number;
  kdf: RecoveryVaultKdf;
  nonce: string;
  ciphertext: string;
  signer: string;
  sig: string;
}

export interface RecoveryVaultSummary {
  slot: string;
  generation: number;
  rev?: number;
  updatedAt: number;
  credentialId?: string;
}

export function isRecoveryVaultSlot(value: unknown): value is string {
  return typeof value === "string" && (value === "passphrase" || value === "managed" || /^prf:[0-9a-f]{16,64}$/.test(value));
}

export function validateRecoveryPassphrase(passphrase: string): { ok: true } | { ok: false; reason: "too_short" | "digits_only" | "weak" } {
  const normalized = passphrase.normalize("NFKC").trim();
  const compact = normalized.replace(/[\s-]+/g, "");
  if (compact.length < 10) return { ok: false, reason: "too_short" };
  if (/^\d+$/.test(compact) && compact.length < 16) return { ok: false, reason: "digits_only" };
  const unique = new Set(compact.toLowerCase());
  if (unique.size < 5) return { ok: false, reason: "weak" };
  return { ok: true };
}

/** Generates a 4-word (~44-bit) human-memorable passphrase from the BIP-39 word list. */
export function generateRecoveryPassphrase(): string {
  const idx = new Uint16Array(4);
  crypto.getRandomValues(idx);
  const phrase = Array.from(idx, (n) => words[n & 2047]!).join(" ");
  idx.fill(0);
  return phrase;
}

function vaultAad(account: string, slot: string, generation: number, rev: number, kdf: RecoveryVaultKdf): Uint8Array {
  return canonicalBytes({ v: RECOVERY_VAULT_VERSION, t: "recovery_vault_aad", account, slot, generation, rev, kdf });
}

function vaultSigningBytes(envelope: Omit<RecoveryVaultEnvelope, "sig">): Uint8Array {
  return canonicalBytes({
    v: envelope.v, t: "recovery_vault_sig", account: envelope.account, slot: envelope.slot,
    generation: envelope.generation, rev: envelope.rev, kdf: envelope.kdf, nonce: envelope.nonce,
    ciphertext: envelope.ciphertext, signer: envelope.signer,
  });
}

function parseKdf(raw: unknown, slot: string): RecoveryVaultKdf {
  if (!isObj(raw)) return fail("invalid vault kdf");
  if (raw.alg === "argon2id") {
    if (slot !== "passphrase") return fail("argon2id kdf requires passphrase slot");
    const o = exactFields(raw, ["alg", "salt", "m", "t", "p"], "vault_kdf");
    const salt = str(o, "salt", (v) => typeof v === "string");
    if (fromB64u(salt).length !== 16) return fail("invalid argon2id salt");
    const { m, t, p } = o;
    if (typeof m !== "number" || !Number.isSafeInteger(m) || m < 65_536 || m > 131_072) return fail("argon2id memory out of bounds");
    if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 3 || t > 5) return fail("argon2id iterations out of bounds");
    if (typeof p !== "number" || !Number.isSafeInteger(p) || p < 1 || p > 2) return fail("argon2id parallelism out of bounds");
    if (m * t > 524_288) return fail("argon2id work factor out of bounds");
    return { alg: "argon2id", salt, m, t, p };
  }
  if (raw.alg === "webauthn-prf-hkdf") {
    if (!slot.startsWith("prf:")) return fail("webauthn-prf-hkdf requires prf slot");
    const o = exactFields(raw, ["alg", "credentialId", "salt"], "vault_kdf");
    const credentialId = str(o, "credentialId", (v) => typeof v === "string" && v.length >= 16 && v.length <= 256 && /^[A-Za-z0-9_-]+$/.test(v));
    const salt = str(o, "salt", (v) => typeof v === "string");
    if (fromB64u(salt).length !== 32) return fail("invalid prf salt");
    return { alg: "webauthn-prf-hkdf", credentialId, salt };
  }
  return fail("unsupported vault kdf");
}

export function parseRecoveryVaultEnvelope(raw: unknown): RecoveryVaultEnvelope {
  if (!isObj(raw)) return fail("vault envelope must be an object");
  const o = exactFields(raw, ["v", "account", "slot", "generation", "rev", "kdf", "nonce", "ciphertext", "signer", "sig"], "recovery_vault");
  if (o.v !== RECOVERY_VAULT_VERSION) return fail("unsupported vault version");
  const account = str(o, "account", isAccountId);
  const slot = str(o, "slot", isRecoveryVaultSlot);
  if (o.generation !== 0 && !isRecoveryGeneration(o.generation)) return fail("invalid vault recovery generation");
  if (typeof o.rev !== "number" || !Number.isSafeInteger(o.rev) || o.rev < 1) return fail("invalid vault revision");
  const kdf = parseKdf(o.kdf, slot);
  const nonce = str(o, "nonce", (v) => typeof v === "string");
  const ciphertext = str(o, "ciphertext", (v) => typeof v === "string");
  if (fromB64u(nonce).length !== 24 || fromB64u(ciphertext).length !== VAULT_CIPHERTEXT_BYTES) return fail("invalid vault ciphertext");
  const signer = str(o, "signer", isDeviceId);
  const sig = str(o, "sig", (v) => typeof v === "string");
  if (fromB64u(sig).length !== 64) return fail("invalid vault signature");
  return { v: 1, account, slot, generation: o.generation, rev: o.rev, kdf, nonce, ciphertext, signer, sig };
}

export function verifyRecoveryVaultEnvelope(list: DeviceList, raw: unknown): RecoveryVaultEnvelope {
  const envelope = parseRecoveryVaultEnvelope(raw);
  if (envelope.account !== list.account) return fail("vault belongs to another account", "wrong_account");
  if (list.frozen) return fail("device list is frozen", "frozen");
  const member = list.requireActive(envelope.signer, "client");
  if (!ed25519Verify(member.sign, vaultSigningBytes(envelope), fromB64u(envelope.sig))) {
    return fail("invalid vault signature", "bad_signature");
  }
  return envelope;
}

function packRecoveryPlaintext(recoveryCode: string, account: string): Uint8Array {
  const trimmed = recoveryCode.trim();
  const isV1 = /^[Bb]1-/.test(trimmed);
  // restoreAccount enforces embedded B1-<account> binding as well as legacy account derivation.
  const checked = restoreAccount(trimmed, account);
  checked.root.seed.fill(0);
  checked.rbox.secretKey.fill(0);
  const entropy = parseRecoveryCode(trimmed);
  try {
    const pt = new Uint8Array(VAULT_PLAINTEXT_BYTES);
    pt[0] = isV1 ? 1 : 0;
    pt.set(entropy, 1);
    return pt;
  } finally {
    entropy.fill(0);
  }
}

function unpackRecoveryPlaintext(plaintext: Uint8Array, account: string): string {
  if (plaintext.length !== VAULT_PLAINTEXT_BYTES) return fail("invalid vault plaintext", "bad_vault");
  const version = plaintext[0];
  if (version !== 0 && version !== 1) return fail("unsupported recovery version in vault", "bad_vault");
  for (let i = 17; i < VAULT_PLAINTEXT_BYTES; i++) {
    if (plaintext[i] !== 0) return fail("corrupted vault padding", "bad_vault");
  }
  const entropy = plaintext.subarray(1, 17);
  const derived = accountFromEntropy(entropy, version === 1 ? account : undefined);
  try {
    if (derived.account !== account) return fail("vault recovery entropy does not match account", "wrong_account");
  } finally {
    derived.root.seed.fill(0);
    derived.rbox.secretKey.fill(0);
  }
  return recoveryCodeOf(entropy, version === 1 ? account : undefined);
}

function signSealedVault(
  account: string, slot: string, generation: number, rev: number, kdf: RecoveryVaultKdf,
  wrapKey: Uint8Array, plaintext: Uint8Array, signer: DeviceIdentity,
): RecoveryVaultEnvelope {
  if (signer.role !== "client") return fail("only active client devices may sign recovery vaults", "not_client");
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305Seal(wrapKey, nonce, plaintext, vaultAad(account, slot, generation, rev, kdf));
  const unsigned = {
    v: RECOVERY_VAULT_VERSION, account, slot, generation, rev, kdf,
    nonce: b64u(nonce), ciphertext: b64u(ciphertext), signer: signer.device,
  };
  const sig = b64u(ed25519Sign(signer.sign.seed, vaultSigningBytes(unsigned)));
  return { ...unsigned, sig };
}

export async function sealPassphraseRecoveryVault(opts: {
  account: string;
  generation: number;
  rev?: number;
  recoveryCode: string;
  passphrase: string;
  signer: DeviceIdentity;
  kdf?: { m: number; t: number; p: number };
}): Promise<RecoveryVaultEnvelope> {
  if (!isAccountId(opts.account)) return fail("invalid vault account");
  if (opts.generation !== 0 && !isRecoveryGeneration(opts.generation)) return fail("invalid vault recovery generation");
  const rev = opts.rev ?? 1;
  if (!Number.isSafeInteger(rev) || rev < 1) return fail("invalid vault revision");
  const check = validateRecoveryPassphrase(opts.passphrase);
  if (!check.ok) throw new ProtocolError("weak_passphrase", `recovery passphrase rejected (${check.reason})`);
  const salt = randomBytes(16);
  const params = opts.kdf ?? VAULT_ARGON2_DEFAULT;
  const kdf = parseKdf({ alg: "argon2id", salt: b64u(salt), m: params.m, t: params.t, p: params.p }, "passphrase");
  const plaintext = packRecoveryPlaintext(opts.recoveryCode, opts.account);
  let wrapKey: Uint8Array | undefined;
  try {
    wrapKey = await argon2idKey(opts.passphrase.normalize("NFKC").trim(), salt, params);
    return signSealedVault(opts.account, "passphrase", opts.generation, rev, kdf, wrapKey, plaintext, opts.signer);
  } finally {
    plaintext.fill(0);
    wrapKey?.fill(0);
  }
}

export async function openPassphraseRecoveryVault(envelope: RecoveryVaultEnvelope, passphrase: string): Promise<string> {
  const parsed = parseRecoveryVaultEnvelope(envelope);
  if (parsed.kdf.alg !== "argon2id") return fail("vault is not passphrase-protected", "bad_vault");
  const salt = fromB64u(parsed.kdf.salt);
  const wrapKey = await argon2idKey(passphrase.normalize("NFKC").trim(), salt, {
    m: parsed.kdf.m, t: parsed.kdf.t, p: parsed.kdf.p,
  });
  let plaintext: Uint8Array | undefined;
  try {
    try {
      plaintext = xchacha20poly1305Open(
        wrapKey, fromB64u(parsed.nonce), fromB64u(parsed.ciphertext),
        vaultAad(parsed.account, parsed.slot, parsed.generation, parsed.rev, parsed.kdf),
      );
    } catch {
      throw new ProtocolError("wrong_passphrase", "could not unlock recovery vault");
    }
    return unpackRecoveryPlaintext(plaintext, parsed.account);
  } finally {
    wrapKey.fill(0);
    plaintext?.fill(0);
  }
}

export function sealPrfRecoveryVault(opts: {
  account: string;
  slot: string;
  generation: number;
  rev?: number;
  recoveryCode: string;
  credentialId: string;
  prfOutput: Uint8Array;
  signer: DeviceIdentity;
}): RecoveryVaultEnvelope {
  if (!isAccountId(opts.account)) return fail("invalid vault account");
  if (opts.generation !== 0 && !isRecoveryGeneration(opts.generation)) return fail("invalid vault recovery generation");
  const rev = opts.rev ?? 1;
  if (!Number.isSafeInteger(rev) || rev < 1) return fail("invalid vault revision");
  if (!isRecoveryVaultSlot(opts.slot) || !opts.slot.startsWith("prf:")) return fail("invalid prf slot");
  if (opts.prfOutput.length < 32) return fail("prf output must be at least 32 bytes");
  const salt = randomBytes(32);
  const kdf = parseKdf({ alg: "webauthn-prf-hkdf", credentialId: opts.credentialId, salt: b64u(salt) }, opts.slot);
  const plaintext = packRecoveryPlaintext(opts.recoveryCode, opts.account);
  let wrapKey: Uint8Array | undefined;
  try {
    wrapKey = hkdfSha256(opts.prfOutput, salt, utf8.encode(`bosun/recovery-vault/prf/v1:${opts.account}:${opts.slot}`), 32);
    return signSealedVault(opts.account, opts.slot, opts.generation, rev, kdf, wrapKey, plaintext, opts.signer);
  } finally {
    plaintext.fill(0);
    wrapKey?.fill(0);
  }
}

export function openPrfRecoveryVault(envelope: RecoveryVaultEnvelope, prfOutput: Uint8Array): string {
  const parsed = parseRecoveryVaultEnvelope(envelope);
  if (parsed.kdf.alg !== "webauthn-prf-hkdf") return fail("vault is not prf-protected", "bad_vault");
  const salt = fromB64u(parsed.kdf.salt);
  const wrapKey = hkdfSha256(prfOutput, salt, utf8.encode(`bosun/recovery-vault/prf/v1:${parsed.account}:${parsed.slot}`), 32);
  let plaintext: Uint8Array | undefined;
  try {
    try {
      plaintext = xchacha20poly1305Open(
        wrapKey, fromB64u(parsed.nonce), fromB64u(parsed.ciphertext),
        vaultAad(parsed.account, parsed.slot, parsed.generation, parsed.rev, parsed.kdf),
      );
    } catch {
      throw new ProtocolError("wrong_passphrase", "could not unlock prf recovery vault");
    }
    return unpackRecoveryPlaintext(plaintext, parsed.account);
  } finally {
    wrapKey.fill(0);
    plaintext?.fill(0);
  }
}
