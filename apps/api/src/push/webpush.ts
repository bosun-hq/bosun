// RFC 8291 (aes128gcm) content encryption and RFC 8292 (VAPID ES256) Web Push transport.
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";

const DEADLINE_MS = 6_000;
const VAPID_TOKEN_TTL_SECONDS = 3_600;
const VAPID_TOKEN_REFRESH_SECONDS = 45 * 60;
const MAX_CACHED_AUDIENCES = 64;
const DEFAULT_RECORD_SIZE = 4_096;
const AES128GCM_HEADER_BYTES = 86;
const AES128GCM_TAG_BYTES = 16;
const MAX_WEBPUSH_BODY_BYTES = 4_096;
const MAX_WEBPUSH_PLAINTEXT_BYTES = MAX_WEBPUSH_BODY_BYTES - AES128GCM_HEADER_BYTES - 1 - AES128GCM_TAG_BYTES;

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localdomain", ".home.arpa"] as const;

const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0", "ascii");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0", "ascii");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0", "ascii");
const VAPID_JWT_HEADER = Buffer.from('{"typ":"JWT","alg":"ES256"}', "ascii").toString("base64url");

export type WebPushKind =
  | "wake"
  | "approval"
  | "task"
  | "usage_limited"
  | "usage_resumed"
  | "usage_stopped"
  | "device_join"
  | "account_recovery";

export type WebPushMessage = {
  endpoint: string;
  p256dh: string;
  auth: string;
  kind: WebPushKind;
  payload: string;
};

export type WebPushResult = "accepted" | "invalid_token" | "unavailable" | { retryAfterSeconds: number };
export type WebPushTransport = (message: WebPushMessage) => Promise<WebPushResult>;

export type WebPushConfig = {
  privateKey: string;
  subject: string;
};

function isCanonicalBase64url(value: string): boolean {
  if (!value || /[^A-Za-z0-9_-]/.test(value)) return false;
  const last = value.slice(-1);
  switch (value.length % 4) {
    case 0: return true;
    case 2: return "AQgw".includes(last);
    case 3: return "AEIMQUYcgkosw048".includes(last);
    default: return false;
  }
}

function decodeCanonicalBase64url(value: unknown, expectedBytes: number): Buffer | undefined {
  if (typeof value !== "string" || !isCanonicalBase64url(value)) return;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === expectedBytes ? decoded : undefined;
}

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
      return g6 === 0 && g7 === 1 ? "loopback" : "private";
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
  const bytes = decodeCanonicalBase64url(value, 65);
  return bytes !== undefined && isP256UncompressedPoint(bytes);
}

export function isWebPushAuth(value: unknown): value is string {
  return decodeCanonicalBase64url(value, 16) !== undefined;
}

export function isVapidSubject(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || /[^!-~]/.test(value)) return false;
  if (value.startsWith("mailto:")) {
    const address = value.slice("mailto:".length);
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address);
  }
  return isWebPushEndpoint(value);
}

/**
 * Parses a VAPID P-256 private key in PKCS#8 PEM, SEC1 EC PEM, or canonical 32-byte base64url form,
 * and returns the signing KeyObject alongside the 65-byte uncompressed base64url public key (`k`).
 */
export function parseVapidPrivateKey(raw: string): { key: KeyObject; publicKey: string } {
  const invalid = () => new Error("Invalid VAPID P-256 private key");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) throw invalid();

  let key: KeyObject;
  if (trimmed.startsWith("-----BEGIN ")) {
    try {
      key = createPrivateKey(trimmed);
    } catch {
      throw invalid();
    }
  } else {
    const scalarBytes = decodeCanonicalBase64url(trimmed, 32);
    if (!scalarBytes) throw invalid();
    const scalar = bytesToBigInt(scalarBytes);
    if (scalar <= 0n || scalar >= P256_N) throw invalid();
    try {
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(scalarBytes);
      const pub = ecdh.getPublicKey();
      if (pub.length !== 65 || pub[0] !== 0x04) throw invalid();
      key = createPrivateKey({
        key: {
          kty: "EC",
          crv: "P-256",
          d: scalarBytes.toString("base64url"),
          x: pub.subarray(1, 33).toString("base64url"),
          y: pub.subarray(33, 65).toString("base64url"),
        },
        format: "jwk",
      });
    } catch {
      throw invalid();
    }
  }

  let jwk: { kty?: string; crv?: string; d?: string; x?: string; y?: string };
  try {
    jwk = key.export({ format: "jwk" }) as typeof jwk;
  } catch {
    throw invalid();
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw invalid();
  }
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  if (x.length !== 32 || y.length !== 32) throw invalid();
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  if (!isP256UncompressedPoint(uncompressed)) throw invalid();
  return { key, publicKey: uncompressed.toString("base64url") };
}

/**
 * Encrypts a single-record Web Push message using RFC 8291 / RFC 8188 `aes128gcm` content coding.
 * Optional `salt` and `asPrivate` allow deterministic verification against RFC 8291 Appendix A.
 */
export function encryptWebPushPayload(params: {
  plaintext: Uint8Array | string;
  uaPublic: string | Uint8Array;
  authSecret: string | Uint8Array;
  salt?: Uint8Array;
  asPrivate?: Uint8Array;
  recordSize?: number;
}): Uint8Array<ArrayBuffer> {
  const plaintext = typeof params.plaintext === "string"
    ? Buffer.from(params.plaintext, "utf8")
    : Buffer.from(params.plaintext);
  const recordSize = params.recordSize ?? DEFAULT_RECORD_SIZE;
  if (!Number.isSafeInteger(recordSize) || recordSize < 18 || recordSize > MAX_WEBPUSH_BODY_BYTES) {
    throw new Error("Invalid aes128gcm record size");
  }
  if (plaintext.length > MAX_WEBPUSH_PLAINTEXT_BYTES || plaintext.length + 1 + AES128GCM_TAG_BYTES > recordSize) {
    throw new Error("Web Push plaintext exceeds single-record limit");
  }

  const uaPublic = typeof params.uaPublic === "string"
    ? decodeCanonicalBase64url(params.uaPublic, 65)
    : Buffer.from(params.uaPublic);
  if (!uaPublic || !isP256UncompressedPoint(uaPublic)) {
    throw new Error("Invalid Web Push p256dh public key");
  }

  const authSecret = typeof params.authSecret === "string"
    ? decodeCanonicalBase64url(params.authSecret, 16)
    : Buffer.from(params.authSecret);
  if (!authSecret || authSecret.length !== 16) {
    throw new Error("Invalid Web Push auth secret");
  }

  const salt = params.salt ? Buffer.from(params.salt) : randomBytes(16);
  if (salt.length !== 16) throw new Error("Invalid Web Push salt");

  const ecdh = createECDH("prime256v1");
  if (params.asPrivate) {
    const priv = Buffer.from(params.asPrivate);
    const scalar = bytesToBigInt(priv);
    if (priv.length !== 32 || scalar <= 0n || scalar >= P256_N) {
      throw new Error("Invalid ephemeral P-256 private key");
    }
    ecdh.setPrivateKey(priv);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  const padded = Buffer.allocUnsafe(plaintext.length + 1);
  plaintext.copy(padded, 0);
  padded[plaintext.length] = 0x02;

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.allocUnsafe(AES128GCM_HEADER_BYTES);
  salt.copy(header, 0);
  header.writeUInt32BE(recordSize, 16);
  header[20] = asPublic.length;
  asPublic.copy(header, 21);

  const out = new Uint8Array(header.length + ciphertext.length);
  out.set(header, 0);
  out.set(ciphertext, header.length);
  return out;
}

/** Builds an RFC 8292 `Authorization: vapid t=<ES256 JWT>, k=<uncompressed P-256 public key>` header value. */
export function createVapidAuthorization(params: {
  audience: string;
  subject: string;
  privateKey: KeyObject;
  publicKey: string;
  nowSeconds: number;
  ttlSeconds?: number;
}): string {
  const ttl = Math.max(60, Math.min(86_400, Math.floor(params.ttlSeconds ?? VAPID_TOKEN_TTL_SECONDS)));
  const claims = Buffer.from(JSON.stringify({
    aud: params.audience,
    exp: Math.floor(params.nowSeconds) + ttl,
    sub: params.subject,
  }), "utf8").toString("base64url");
  const unsigned = `${VAPID_JWT_HEADER}.${claims}`;
  const signature = sign("sha256", Buffer.from(unsigned, "ascii"), {
    key: params.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  if (signature.length !== 64) throw new Error("Unexpected ES256 signature length");
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${params.publicKey}`;
}

function retryAfter(response: Response, now: number): number {
  const header = response.headers.get("retry-after") ?? "";
  const seconds = /^\d{1,10}$/.test(header) ? Number(header) : (Date.parse(header) - now) / 1_000;
  return Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.min(3_600, Math.ceil(seconds))) : 60;
}

export function createWebPushTransport(
  config: WebPushConfig,
  {
    http = fetch,
    now = Date.now,
    allowLoopback = false,
    onAuthorizationFailure = () => {},
  }: {
    http?: (url: string, init: RequestInit) => Promise<Response>;
    now?: () => number;
    allowLoopback?: boolean;
    onAuthorizationFailure?: () => void;
  } = {},
): WebPushTransport {
  if (!isVapidSubject(config.subject)) throw new Error("Invalid VAPID subject");
  const { key: privateKey, publicKey } = parseVapidPrivateKey(config.privateKey);
  const subject = config.subject;

  const tokenCache = new Map<string, { issued: number; header: string }>();
  let lastAuthorizationSignal = -Infinity;

  function signalAuthorizationFailure(): void {
    const at = performance.now();
    if (at - lastAuthorizationSignal < 60_000) return;
    lastAuthorizationSignal = at;
    onAuthorizationFailure();
  }

  function authorizationFor(audience: string, nowMs: number): string {
    const nowSeconds = Math.floor(nowMs / 1_000);
    const cached = tokenCache.get(audience);
    if (cached && nowSeconds >= cached.issued && nowSeconds - cached.issued < VAPID_TOKEN_REFRESH_SECONDS) {
      return cached.header;
    }
    const header = createVapidAuthorization({
      audience,
      subject,
      privateKey,
      publicKey,
      nowSeconds,
      ttlSeconds: VAPID_TOKEN_TTL_SECONDS,
    });
    if (tokenCache.size >= MAX_CACHED_AUDIENCES && !tokenCache.has(audience)) {
      const oldest = tokenCache.keys().next().value;
      if (oldest !== undefined) tokenCache.delete(oldest);
    }
    tokenCache.set(audience, { issued: nowSeconds, header });
    return header;
  }

  return async message => {
    if (!isWebPushEndpoint(message.endpoint, { allowLoopback }) ||
        !isWebPushP256dh(message.p256dh) || !isWebPushAuth(message.auth)) {
      return "unavailable";
    }
    try {
      const encrypted = encryptWebPushPayload({
        plaintext: message.payload,
        uaPublic: message.p256dh,
        authSecret: message.auth,
      });
      const audience = new URL(message.endpoint).origin;
      const authorization = authorizationFor(audience, now());
      const response = await http(message.endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization,
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: message.kind === "wake" ? "0" : "60",
          urgency: message.kind === "wake" ? "normal" : "high",
        },
        body: encrypted,
        signal: AbortSignal.timeout(DEADLINE_MS),
      });
      void response.body?.cancel().catch(() => {});
      if (response.status === 201 || response.status === 204 || response.status === 200 || response.status === 202) {
        return "accepted";
      }
      if (response.status === 404 || response.status === 410) {
        return "invalid_token";
      }
      if (response.status === 429) {
        return { retryAfterSeconds: retryAfter(response, now()) };
      }
      if (response.status === 401 || response.status === 403) {
        tokenCache.delete(audience);
        signalAuthorizationFailure();
      }
    } catch {
      // Transport errors can include push subscription endpoints and VAPID headers.
    }
    return "unavailable";
  };
}
