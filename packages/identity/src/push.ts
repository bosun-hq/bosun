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
export interface WebPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export type PushDelivery =
  | { provider?: never; token: string; kind: AnyPushKind }
  | { provider?: never; token: string; kind: "activity"; event: ActivityEvent; sealed: string }
  | { provider: "fcm"; token: string; kind: AnyPushKind }
  | { provider: "fcm"; token: string; kind: "activity"; event?: never; sealed: string }
  | { provider: "web"; endpoint: string; p256dh: string; auth: string; kind: AnyPushKind };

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

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localdomain", ".home.arpa"] as const;

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function isP256UncompressedPoint(bytes: Uint8Array): boolean {
  if (bytes.length !== 65 || bytes[0] !== 0x04) return false;
  const x = bytesToBigInt(bytes.subarray(1, 33));
  const y = bytesToBigInt(bytes.subarray(33, 65));
  if (x >= P256_P || y >= P256_P) return false;
  const lhs = (y * y) % P256_P;
  const rhs = (((x * x) % P256_P) * x + P256_A * x + P256_B) % P256_P;
  return lhs === rhs;
}

function classifyIpv4(a: number, b: number, c: number): "loopback" | "private" | "public" {
  if (a === 127) return "loopback";
  if (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  ) {
    return "private";
  }
  return "public";
}

function parseIpv6Groups(address: string): number[] | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups: number[] = [];
    for (const token of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(parseInt(token, 16));
    }
    return groups;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right || left.length + right.length >= 8) return null;
  const missing = 8 - left.length - right.length;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function classifyHost(hostname: string): "loopback" | "private" | "public" {
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    const groups = parseIpv6Groups(lower.slice(1, -1));
    if (!groups) return "private";
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      if (g6 === 0 && g7 === 1) return "loopback";
      return "private"; // :: unspecified and deprecated IPv4-compatible addresses
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return classifyIpv4(g6 >> 8, g6 & 0xff, g7 >> 8);
    }
    if (
      (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) ||
      (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) ||
      (g0 & 0xfe00) === 0xfc00 ||
      (g0 & 0xffc0) === 0xfe80 ||
      (g0 & 0xffc0) === 0xfec0 ||
      (g0 & 0xff00) === 0xff00
    ) {
      return "private";
    }
    return "public";
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some(octet => octet > 255)) return "private";
    return classifyIpv4(octets[0]!, octets[1]!, octets[2]!);
  }
  const host = lower.replace(/\.+$/, "");
  if (!host) return "private";
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (!host.includes(".") || PRIVATE_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return "private";
  return "public";
}

export function isWebPushEndpoint(value: unknown, options?: { allowLoopback?: boolean }): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048 || /[^!-~]/.test(value)) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.hash) return false;
  const hostClass = classifyHost(url.hostname);
  if (hostClass === "loopback") {
    return options?.allowLoopback === true && (url.protocol === "https:" || url.protocol === "http:");
  }
  return hostClass === "public" && url.protocol === "https:";
}

export function isWebPushP256dh(value: unknown): value is string {
  const bytes = pushBytes(value, 65);
  return bytes !== null && isP256UncompressedPoint(bytes);
}

export function isWebPushAuth(value: unknown): value is string {
  return pushBytes(value, 16) !== null;
}

export function isWebPushSubscription(
  value: unknown,
  options?: { allowLoopback?: boolean },
): value is WebPushSubscription {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { endpoint, p256dh, auth } = value as Record<string, unknown>;
  return isWebPushEndpoint(endpoint, options) && isWebPushP256dh(p256dh) && isWebPushAuth(auth);
}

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
