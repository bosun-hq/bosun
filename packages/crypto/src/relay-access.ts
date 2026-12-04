import { canonicalBytes } from "./canonical.ts";
import { ed25519Sign, ed25519Verify, sha256 } from "./primitives.ts";

export interface RelayAccessClaims {
  iss: string;
  aud: string;
  account: string;
  device: string;
  role: "client" | "machine";
  pub: string;
  iat: number;
  exp: number;
}

interface RelayAccessVerifier {
  issuer: string;
  audience: string;
  keys: ReadonlyMap<string, Uint8Array>;
  /** Current Unix time in seconds. */
  now: number;
}

type JsonObject = Record<string, unknown>;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const algorithm = "Ed25519";
const tokenType = "bosun-relay-access+jwt";
const maxTokenBytes = 2048;
const signatureLength = 86; // 64 bytes encoded as unpadded base64url.
const headerFields = ["alg", "typ", "kid"];
const claimFields = ["iss", "aud", "account", "device", "role", "pub", "iat", "exp"];

// All segments are bounded by maxTokenBytes. Use the web base64 APIs so the
// proof helpers and token codec can load in the same package on NSH and Bun.
function encodeSegment(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeSegment(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw new TypeError("invalid base64url segment");
  const base64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(text.length / 4) * 4, "=")), char => char.charCodeAt(0));
  if (encodeSegment(bytes) !== text) throw new TypeError("invalid base64url segment");
  return bytes;
}

export function decodeRelayAccessKey(text: string): Uint8Array {
  if (text.length !== 43) throw new TypeError("invalid relay key");
  return decodeSegment(text);
}

function hasFields(value: unknown, fields: readonly string[]): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function parseObject(segment: string, fields: readonly string[]): JsonObject | null {
  const text = decoder.decode(decodeSegment(segment));
  const parsed: unknown = JSON.parse(text);
  if (!hasFields(parsed, fields)) return null;
  // JSON.parse keeps only the last occurrence of a key. In valid JSON a string
  // token followed by a colon is an object key. The closed schemas below allow
  // no nested values, so any extra key also rejects a duplicate that overwrote one.
  const keys = text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*(:)?/g);
  let count = 0;
  for (const token of keys) if (token[1]) count++;
  return count === fields.length ? parsed : null;
}

function isCanonicalOrigin(value: unknown, secure: "https:" | "wss:", loopback: "http:" | "ws:"): value is string {
  if (typeof value !== "string") return false;
  const url = new URL(value);
  if (url.origin !== value) return false;
  return url.protocol === secure || (url.protocol === loopback && (
    url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
  ));
}

function deviceId(publicKey: Uint8Array): string {
  // Protocol §11.1 identifies a device with the first 130 bits of the signing
  // key's SHA-256 digest. This avoids an identity -> crypto -> identity cycle.
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const digest = sha256(publicKey);
  let id = "dev_";
  for (let bit = 0; bit < 130; bit += 5) {
    const index = bit >> 3;
    const word = (digest[index]! << 8) | digest[index + 1]!;
    id += alphabet[(word >>> (11 - (bit & 7))) & 31]!;
  }
  return id;
}

function parseClaims(value: JsonObject): { claims: RelayAccessClaims; publicKey: Uint8Array } | null {
  const { iss, aud, account, device, role, pub, iat, exp } = value;
  if (!isCanonicalOrigin(iss, "https:", "http:") || !isCanonicalOrigin(aud, "wss:", "ws:") ||
      typeof account !== "string" || !/^acc_[a-z2-7]{26}$/.test(account) || typeof device !== "string" ||
      (role !== "client" && role !== "machine") || typeof pub !== "string" ||
      typeof iat !== "number" || typeof exp !== "number" || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
      exp <= iat || exp - iat > 120) return null;
  const publicKey = decodeRelayAccessKey(pub);
  if (deviceId(publicKey) !== device) return null;
  return { claims: { iss, aud, account, device, role, pub, iat, exp }, publicKey };
}

export function issueRelayAccessToken(claims: RelayAccessClaims, kid: string, privateKey: Uint8Array): string {
  const parsed = hasFields(claims, claimFields) ? parseClaims(claims) : null;
  if (!parsed || typeof kid !== "string" || !kid || kid.length > maxTokenBytes || privateKey.length !== 32) {
    throw new TypeError("invalid relay access credential");
  }
  const header = encodeSegment(encoder.encode(JSON.stringify({ alg: algorithm, typ: tokenType, kid })));
  const body = encodeSegment(encoder.encode(JSON.stringify(parsed.claims)));
  const input = `${header}.${body}`;
  if (input.length + 1 + signatureLength > maxTokenBytes) throw new TypeError("relay access credential exceeds its limit");
  return `${input}.${encodeSegment(ed25519Sign(privateKey, encoder.encode(input)))}`;
}

export function verifyRelayAccessToken(
  token: unknown, { issuer, audience, keys, now }: RelayAccessVerifier,
): (RelayAccessClaims & { kid: string; publicKey: Uint8Array }) | null {
  if (typeof token !== "string" || token.length > maxTokenBytes || !Number.isSafeInteger(now)) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts as [string, string, string];
  try {
    const protectedHeader = parseObject(header, headerFields);
    const kid = protectedHeader?.kid;
    if (protectedHeader?.alg !== algorithm || protectedHeader.typ !== tokenType || typeof kid !== "string" || !kid) return null;
    const key = keys.get(kid);
    if (!key || signature.length !== signatureLength) return null;
    const payload = parseObject(body, claimFields);
    const parsed = payload && parseClaims(payload);
    if (!parsed) return null;
    const { claims, publicKey } = parsed;
    if (claims.iss !== issuer || claims.aud !== audience || claims.iat > now + 5 || claims.exp <= now) return null;
    if (!ed25519Verify(key, encoder.encode(`${header}.${body}`), decodeSegment(signature))) return null;
    return { ...claims, kid, publicKey };
  } catch {
    return null;
  }
}

export function relayTransportAuthDigest(input: { relay: string; account: string; device: string; nonce: string; at: number }): Uint8Array {
  const { relay, account, device, nonce, at } = input;
  return sha256(canonicalBytes({ v: 0, t: "relay_transport_auth", relay, account, device, nonce, at }));
}

export function machineDirectAuthDigest(input: {
  account: string; device: string; machine: string; origin: string; nonce: string; at: number;
}): Uint8Array {
  const { account, device, machine, origin, nonce, at } = input;
  return sha256(canonicalBytes({ v: 0, t: "machine_direct_auth", account, device, machine, origin, nonce, at }));
}
