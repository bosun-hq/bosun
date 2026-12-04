import { canonicalBytes, openSealedBox, sealBox, sha256, x25519PublicKey, x25519SharedSecret } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";
import type { AccountKeys } from "./account.ts";
import type { DeviceList, RecoveryRotateEntry } from "./device-list.ts";
import { equalBytes, fail } from "./wire.ts";

export const MAX_RECOVERY_GENERATION = 64;
export const isRecoveryGeneration = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_RECOVERY_GENERATION;

function historyHash({ account, generation, prev, root, rbox }: Pick<RecoveryRotateEntry, "account" | "generation" | "prev" | "root" | "rbox">) {
  return sha256(canonicalBytes(["bosun.recovery.history.v1", account, generation, prev, root, rbox]));
}

export function sealRecoveryHistory(entry: Parameters<typeof historyHash>[0], precedingSecret: Uint8Array): string {
  const plaintext = new Uint8Array(64);
  plaintext.set(historyHash(entry));
  plaintext.set(precedingSecret, 32);
  try {
    return b64u(sealBox(fromB64u(entry.rbox), plaintext));
  } finally {
    plaintext.fill(0);
  }
}

/** Public, canonical X25519 coordinates that yield a nonzero shared secret. */
export function validRecoveryBoxKey(key: Uint8Array): boolean {
  if (key.length !== 32 || key[31]! >= 0x80 ||
      (key[31] === 0x7f && key[0]! >= 0xed && key.subarray(1, 31).every(byte => byte === 0xff))) return false;
  try {
    const probe = x25519SharedSecret(new Uint8Array(32), key);
    const valid = probe.some(byte => byte !== 0);
    probe.fill(0);
    return valid;
  } catch {
    return false;
  }
}

export function verifyRecoveryKeys(list: DeviceList, keys: AccountKeys, generation = list.recoveryGeneration): void {
  list.requireOpen();
  if (keys.account !== list.account) fail("the recovery keys are for another account", "wrong_account");
  const verified = list.recoveryKeysAt(generation);
  if (generation !== list.recoveryGeneration || !verified || (generation > 0) !== (keys.recoveryVersion === 1) ||
      !equalBytes(verified.root, keys.root.publicKey) || !equalBytes(verified.rbox, keys.rbox.publicKey)) {
    fail("the recovery keys do not match the current verified generation", "recovery_integrity");
  }
}

function openHistoryLink(entry: RecoveryRotateEntry, secret: Uint8Array, precedingPublic: Uint8Array): Uint8Array {
  let plaintext: Uint8Array | undefined;
  try {
    plaintext = openSealedBox(secret, fromB64u(entry.history));
    const previous = plaintext.subarray(32);
    if (plaintext.length !== 64 || !equalBytes(plaintext.subarray(0, 32), historyHash(entry)) ||
        !equalBytes(x25519PublicKey(previous), precedingPublic)) return fail("invalid recovery history link", "recovery_integrity");
    return previous.slice();
  } catch {
    return fail("invalid recovery history link", "recovery_integrity");
  } finally {
    plaintext?.fill(0);
  }
}

/** Shares one backward walk across the escrow pages of a single recovery attempt. */
export class RecoveryHistory {
  private readonly secrets: Uint8Array[];
  private lowest: number;
  private closed = false;

  constructor(
    private readonly list: DeviceList,
    private readonly reader: AccountKeys,
    private readonly generation = list.recoveryGeneration,
  ) {
    verifyRecoveryKeys(list, reader, generation);
    this.secrets = [];
    this.secrets[generation] = reader.rbox.secretKey.slice();
    this.lowest = generation;
  }

  /** The caller owns and must erase this temporary copy after opening the grant. */
  open(list: DeviceList, reader: AccountKeys, generation: number): Uint8Array {
    this.list.requireOpen();
    if (this.closed || list !== this.list || reader !== this.reader || this.generation !== list.recoveryGeneration ||
        (generation !== 0 && !isRecoveryGeneration(generation)) || generation > this.generation) {
      return fail("the recovery history does not cover the requested generation", "recovery_integrity");
    }
    try {
      while (this.lowest > generation) {
        const entry = list.recoveryRotationAt(this.lowest);
        const preceding = list.recoveryKeysAt(this.lowest - 1);
        if (!entry || !preceding) return fail("missing recovery history link", "recovery_integrity");
        this.secrets[this.lowest - 1] = openHistoryLink(entry, this.secrets[this.lowest]!, preceding.rbox);
        this.lowest--;
      }
      return this.secrets[generation]!.slice();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.closed = true;
    for (const secret of this.secrets) secret?.fill(0);
    this.secrets.length = 0;
  }
}

export function openRecoveryHistory(list: DeviceList, reader: AccountKeys, generation: number): Uint8Array {
  const history = new RecoveryHistory(list, reader);
  try {
    return history.open(list, reader, generation);
  } finally {
    history.close();
  }
}
