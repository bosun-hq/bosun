// Device-signed push routing keys (§§11.11, 11.14). Provider tokens never enter this proof.
import { canonicalBytes, ed25519Sign, ed25519Verify, x25519SharedSecret } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import type { DeviceList } from "./device-list.ts";
import { isDeviceId } from "./ids.ts";

export const PUSH_CLOCK_SKEW_MS = 30_000;
export const PUSH_KEY_LEASE_MS = 86_400_000;
export const PUSH_ROW_LEASE_MS = 300_000;
export const MAX_ACTIVITY_ROW_BYTES = 1050;
export const ACTIVITY_BUNDLE_BUCKETS = [768, 1536, 2688] as const;
export const MAX_PUSH_TARGETS = 32;
export const PUSH_KINDS = ["wake", "approval", "task", "usage_limited", "usage_resumed", "usage_stopped"] as const;
export type PushKind = typeof PUSH_KINDS[number];
/** Account-originated push notices (never accepted from machine `push_notify`). */
export const ACCOUNT_PUSH_KINDS = ["device_join", "account_recovery"] as const;
export type AccountPushKind = typeof ACCOUNT_PUSH_KINDS[number];
export type AnyPushKind = PushKind | AccountPushKind;
export type ActivityEvent = "start" | "update" | "end";
export type PushDelivery =
  | { provider?: never; token: string; kind: AnyPushKind }
  | { provider?: never; token: string; kind: "activity"; event: ActivityEvent; sealed: string }
  | { provider: "fcm"; token: string; kind: AnyPushKind }
  | { provider: "fcm"; token: string; kind: "activity"; event?: never; sealed: string };

export interface ActivityKey {
  key: string;
  issued: number;
  expires: number;
  sig: string;
}
export type ActivityTarget = ActivityKey & { device: string };

export const isPushKind = (value: unknown): value is PushKind => PUSH_KINDS.some(kind => kind === value);
export const isPushToken = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{2}){1,256}$/.test(value);
export const isFcmToken = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 2_048 && !/[^!-~]/.test(value);
export const isPushTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function pushBytes(value: unknown, min: number, max = min): Uint8Array | null {
  if (typeof value !== "string" || value.length > Math.ceil(max * 4 / 3)) return null;
  try {
    const bytes = fromB64u(value);
    return bytes.length >= min && bytes.length <= max ? bytes : null;
  } catch { return null; }
}

const keyContext = (account: string, device: string, { key, issued, expires }: Omit<ActivityKey, "sig">) =>
  canonicalBytes(["bosun.activity.key.v0", account, device, key, issued, expires]);

export function signActivityKey(account: string, device: DeviceIdentity, key: string, issued: number): ActivityKey {
  const proof = { key, issued, expires: issued + PUSH_KEY_LEASE_MS };
  return { ...proof, sig: b64u(ed25519Sign(device.sign.seed, keyContext(account, device.device, proof))) };
}

const ACTIVITY_KEY_CACHE_MAX = 512;
const verifiedActivityKeys = new Map<string, Uint8Array>();

export function clearActivityKeyCache(): void {
  verifiedActivityKeys.clear();
}

export function verifyActivityKey(list: DeviceList, device: string, proof: ActivityKey, now: number): boolean {
  if (!isPushTime(proof.issued) || !isPushTime(proof.expires) ||
      proof.issued > now + PUSH_CLOCK_SKEW_MS || proof.expires <= now ||
      proof.expires <= proof.issued || proof.expires - proof.issued > PUSH_KEY_LEASE_MS || list.frozen) return false;
  if (typeof proof.key !== "string" || typeof proof.sig !== "string") return false;
  try {
    const member = list.requireActive(device, "client");
    const cacheKey = `${list.account}\0${device}\0${proof.key}\0${proof.issued}\0${proof.expires}\0${proof.sig}`;
    const cachedSign = verifiedActivityKeys.get(cacheKey);
    if (cachedSign && cachedSign.length === member.sign.length) {
      let match = true;
      for (let i = 0; i < cachedSign.length; i++) {
        if (cachedSign[i] !== member.sign[i]) { match = false; break; }
      }
      if (match) return true;
    }
    const key = pushBytes(proof.key, 32);
    const sig = pushBytes(proof.sig, 64);
    if (!key || !sig) return false;
    // Reject low-order public keys, including all zero, before treating this as a delivery target.
    x25519SharedSecret(new Uint8Array(32), key).fill(0);
    const ok = ed25519Verify(member.sign, keyContext(list.account, device, proof), sig);
    if (ok) {
      if (verifiedActivityKeys.size >= ACTIVITY_KEY_CACHE_MAX) {
        const oldest = verifiedActivityKeys.keys().next().value;
        if (oldest !== undefined) verifiedActivityKeys.delete(oldest);
      }
      verifiedActivityKeys.set(cacheKey, member.sign);
    }
    return ok;
  } catch { return false; }
}

export const activityRowContext = (account: string, to: string, key: string) =>
  canonicalBytes(["bosun.activity.row.v0", account, to, key]);

export function activityRowSigningBytes(context: Uint8Array, body: Uint8Array): Uint8Array {
  const input = new Uint8Array(4 + context.length + body.length);
  new DataView(input.buffer).setUint32(0, context.length);
  input.set(context, 4);
  input.set(body, 4 + context.length);
  return input;
}

export function activityTarget(value: unknown): ActivityTarget | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 5) return null;
  const { device, key, issued, expires, sig } = value as Record<string, unknown>;
  if (!isDeviceId(device) || typeof key !== "string" || !isPushTime(issued) || !isPushTime(expires) ||
      typeof sig !== "string") return null;
  return { device, key, issued, expires, sig };
}
