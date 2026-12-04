import { b64u } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import { entryHash, exactFields, parseCheckpoint, parseDeviceEntry, type Checkpoint, type DeviceList, type RecoveryRotateEntry } from "./device-list.ts";
import { isAccountId, isDeviceId } from "./ids.ts";
import { bin, closed, fail, int, randomBytes, sign, signingDigest, str, verify, without } from "./wire.ts";

const MAX_LIFETIME_MS = 300_000;
const SUPPORT = ["client", "nonce", "ckpt", "expiresAt", "sig"];
const REQUEST_DOMAIN = "bosun.recovery.rotation-support-request.v1";
const RESPONSE_DOMAIN = "bosun.recovery.rotation-support.v1";
export const RECOVERY_ROTATION_ABORT_DOMAIN = "bosun.recovery.rotate-abort.v1";

export interface RecoveryRotationSupportRequest {
  v: 0; t: "recovery_rotation_support_request"; client: string; nonce: string;
  ckpt: Checkpoint; expiresAt: number; sig: string;
}

export interface RecoveryRotationSupport {
  account: string; device: string; client: string; nonce: string;
  ckpt: Checkpoint; expiresAt: number; sig: string;
}

type Evidence = Pick<RecoveryRotationSupportRequest, "ckpt" | "client" | "nonce" | "expiresAt">;

function parseEvidence(value: Record<string, unknown>) {
  return {
    client: str(value, "client", isDeviceId), nonce: bin(value, "nonce", { exact: 16 }),
    ckpt: parseCheckpoint(value.ckpt), expiresAt: int(value, "expiresAt"), sig: bin(value, "sig", { exact: 64 }),
  };
}

export function parseRecoveryRotationSupportRequest(raw: unknown): RecoveryRotationSupportRequest {
  const value = closed(raw, "recovery_rotation_support_request", ["v", "t", ...SUPPORT]);
  return { v: 0, t: "recovery_rotation_support_request", ...parseEvidence(value) };
}

export function parseRecoveryRotationSupport(raw: unknown): RecoveryRotationSupport {
  const value = exactFields(raw, ["account", "device", ...SUPPORT], "recovery rotation support");
  return { account: str(value, "account", isAccountId), device: str(value, "device", isDeviceId), ...parseEvidence(value) };
}

function sameCheckpoint(a: Checkpoint, b: Checkpoint) {
  return a.account === b.account && a.seq === b.seq && a.hash === b.hash;
}

function requireEvidence(list: DeviceList, evidence: Evidence, now: number): void {
  list.requireOpen();
  if (evidence.expiresAt <= now) fail("recovery support has expired", "support_expired");
  if (evidence.expiresAt > now + MAX_LIFETIME_MS || !sameCheckpoint(list.checkpoint(), evidence.ckpt)) {
    fail("recovery support does not match the current checkpoint", "invalid_support");
  }
}

export function buildRecoveryRotationSupportRequest(
  list: DeviceList, client: DeviceIdentity, input: { expiresAt: number; nonce?: string },
): RecoveryRotationSupportRequest {
  list.requireOpen();
  list.requireActive(client.device, "client");
  const fields = { v: 0 as const, t: "recovery_rotation_support_request" as const, client: client.device,
    nonce: input.nonce ?? b64u(randomBytes(16)), ckpt: list.checkpoint(), expiresAt: input.expiresAt };
  return parseRecoveryRotationSupportRequest({ ...fields, sig: b64u(sign(client.sign.seed, [REQUEST_DOMAIN, fields])) });
}

export function verifyRecoveryRotationSupportRequest(
  list: DeviceList, raw: unknown, now: number,
): RecoveryRotationSupportRequest {
  const request = parseRecoveryRotationSupportRequest(raw);
  requireEvidence(list, request, now);
  const client = list.requireActive(request.client, "client");
  if (!verify(client.sign, [REQUEST_DOMAIN, without(request, "sig")], request.sig)) {
    fail("recovery support request signature does not verify", "invalid_support");
  }
  return request;
}

export function buildRecoveryRotationSupport(
  list: DeviceList, device: DeviceIdentity, request: RecoveryRotationSupportRequest,
): RecoveryRotationSupport {
  list.requireOpen();
  list.requireActive(device.device);
  if (!sameCheckpoint(list.checkpoint(), request.ckpt)) fail("recovery checkpoint changed", "invalid_support");
  const fields = {
    account: list.account, device: device.device, client: request.client,
    nonce: request.nonce, ckpt: request.ckpt, expiresAt: request.expiresAt,
  };
  return { ...fields, sig: b64u(sign(device.sign.seed, [RESPONSE_DOMAIN, fields])) };
}

export function verifyRecoveryRotationSupport(
  list: DeviceList, raw: unknown, expected: Evidence, now: number,
): RecoveryRotationSupport {
  const support = parseRecoveryRotationSupport(raw);
  requireEvidence(list, support, now);
  if (support.account !== list.account || support.client !== expected.client ||
      support.nonce !== expected.nonce || support.expiresAt !== expected.expiresAt ||
      !sameCheckpoint(support.ckpt, expected.ckpt)) fail("recovery support does not match the attempt", "invalid_support");
  const device = list.requireActive(support.device);
  if (!verify(device.sign, [RESPONSE_DOMAIN, without(support, "sig")], support.sig)) {
    fail("recovery support signature does not verify", "invalid_support");
  }
  return support;
}

export function recoveryAuthV1Digest(input: {
  relay: string; account: string; nonce: string; at: number; generation: number;
}): Uint8Array {
  const { relay, account, nonce, at, generation } = input;
  return signingDigest({ v: 0, t: "relay_recovery_auth_v1", relay, account, nonce, at, generation });
}

export interface RecoveryRotationAbort {
  entry: RecoveryRotateEntry;
  sig: string;
}

export function recoveryRotationAbortStatement(
  entry: Pick<RecoveryRotateEntry, "account" | "seq">, hash: string,
): [string, string, number, string, "abort"] {
  return [RECOVERY_ROTATION_ABORT_DOMAIN, entry.account, entry.seq, hash, "abort"];
}

export function recoveryRotationAbortDigest(entry: RecoveryRotateEntry): Uint8Array {
  return signingDigest(recoveryRotationAbortStatement(entry, b64u(entryHash(entry))));
}

export function parseRecoveryRotationAbort(raw: unknown): RecoveryRotationAbort {
  const value = exactFields(raw, ["entry", "sig"], "recovery rotation abort");
  const entry = parseDeviceEntry(value.entry);
  if (entry.op !== "recovery_rotate") return fail("recovery rotation abort requires a recovery_rotate entry");
  return { entry, sig: bin(value, "sig", { exact: 64 }) };
}

export function buildRecoveryRotationAbort(
  entry: RecoveryRotateEntry, author: DeviceIdentity,
): RecoveryRotationAbort {
  if (entry.author !== author.device) fail("recovery rotation abort must be signed by the entry author", "unauthorized");
  const hash = b64u(entryHash(entry));
  const sig = b64u(sign(author.sign.seed, recoveryRotationAbortStatement(entry, hash)));
  return parseRecoveryRotationAbort({ entry, sig });
}

export function verifyRecoveryRotationAbort(
  list: DeviceList, raw: unknown,
): { abort: RecoveryRotationAbort; hash: Uint8Array } {
  const abort = parseRecoveryRotationAbort(raw);
  if (abort.entry.account !== list.account) fail("recovery rotation abort belongs to another account", "wrong_account");
  const author = list.requireActive(abort.entry.author, "client");
  if (!verify(author.sign, without(abort.entry, "sig"), abort.entry.sig)) {
    fail("recovery rotation entry signature does not verify", "bad_signature");
  }
  const hash = entryHash(abort.entry);
  if (!verify(author.sign, recoveryRotationAbortStatement(abort.entry, b64u(hash)), abort.sig)) {
    fail("recovery rotation abort signature does not verify", "bad_signature");
  }
  return { abort, hash };
}
