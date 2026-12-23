// Bun's hash API produces fixed-size digests; compare them with the
// constant-time primitive exposed through node:crypto.
import { timingSafeEqual } from "node:crypto";
import type { ApnsNotification, ApnsTransport } from "./apns.ts";
import type { FcmMessage, FcmTransport } from "./fcm.ts";
import { isWebPushAuth, isWebPushEndpoint, isWebPushP256dh, type WebPushTransport } from "./webpush.ts";

export const MAX_REQUEST_BYTES = 8192;
const MAX_APNS_BYTES = 4096;
const APNS_TOPIC = "dev.bosun.client";
const ACTIVITY_DISMISS_SECONDS = 180;
const ACTIVITY_STALE_SECONDS = 240;
// These unpadded lengths decode to exactly 768, 1536, or 2688 opaque bytes.
const SEALED_LENGTHS = new Set([1024, 2048, 3584]);
const RELAY_BURST = 60;
const RELAY_REFILL_MS = 1000;
const TOKEN_LIMIT = 10;
const TOKEN_WINDOW_MS = 60_000;
const BANNERS = {
  approval: "A task needs your approval",
  task: "A task needs your attention",
  usage_limited: "A thread paused at its usage limit",
  usage_resumed: "Usage reset, paused work continued",
  usage_stopped: "Auto-continue stopped",
  device_join: "A new device wants to join your account",
  account_recovery: "A device was added to your account using a recovery key",
} as const;
const WEB_WAKE_BODY = "New activity in Bosun";

type ApnsRequest =
  | { token: string; kind: "wake" | keyof typeof BANNERS }
  | { token: string; kind: "activity"; event: "start" | "update" | "end"; sealed: string };
type WebPushRequest = {
  provider: "web";
  endpoint: string;
  p256dh: string;
  auth: string;
  kind: "wake" | keyof typeof BANNERS;
};
type PushRequest = (ApnsRequest & { provider?: undefined }) | (FcmMessage & { provider: "fcm" }) | WebPushRequest;

function isBase64url(value: string): boolean {
  if (!value || /[^A-Za-z0-9_-]/.test(value)) return false;
  const last = value.slice(-1);
  switch (value.length % 4) {
    case 0: return true;
    case 2: return "AQgw".includes(last);
    case 3: return "AEIMQUYcgkosw048".includes(last);
    default: return false;
  }
}

function parsePushRequest(source: string, allowLoopbackWebPush = false): PushRequest | undefined {
  const value: unknown = JSON.parse(source);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const { token, kind, event, sealed, provider, endpoint, p256dh, auth } = value as Record<string, unknown>;

  // All allowed values are strings. Counting JSON string literals after parsing
  // also rejects duplicate keys that JSON.parse would otherwise overwrite.
  const fields = Object.keys(value).length;
  if (source.match(/"(?:[^"\\]|\\.)*"/gs)?.length !== fields * 2) return;
  const notice = kind === "wake" || (typeof kind === "string" && Object.hasOwn(BANNERS, kind))
    ? kind as "wake" | keyof typeof BANNERS : undefined;
  if (provider === "web") {
    if (fields === 5 && notice &&
        isWebPushEndpoint(endpoint, { allowLoopback: allowLoopbackWebPush }) &&
        isWebPushP256dh(p256dh) && isWebPushAuth(auth)) {
      return { provider, endpoint, p256dh, auth, kind: notice };
    }
    return;
  }
  if (typeof token !== "string") return;
  const bundle = typeof sealed === "string" && SEALED_LENGTHS.has(sealed.length) && isBase64url(sealed)
    ? sealed : undefined;
  if (provider === "fcm") {
    if (!/^[!-~]{1,2048}$/.test(token)) return;
    if (kind === "activity" && fields === 4 && bundle) return { provider, token, kind, sealed: bundle };
    if (fields === 3 && notice) return { provider, token, kind: notice };
    return;
  }
  if (provider !== undefined || !/^(?:[a-f0-9]{2}){1,256}$/.test(token)) return;
  if (kind === "activity" && fields === 4 &&
      (event === "start" || event === "update" || event === "end") && bundle) {
    return { token, kind, event, sealed: bundle };
  }
  if (fields === 2 && notice) return { token, kind: notice };
}

function notification(push: ApnsRequest, now: number): ApnsNotification {
  const { token, kind } = push;
  if (kind === "activity") {
    const { event, sealed } = push;
    const timestamp = Math.floor(now / 1000);
    const aps = {
      timestamp,
      event,
      "content-state": { sealed },
      ...(event === "start" && {
        "attributes-type": "BosunActivityAttributes",
        attributes: {},
        alert: { title: "Bosun", body: "Bosun activity started" },
      }),
      ...(event === "end"
        ? { "dismissal-date": timestamp + ACTIVITY_DISMISS_SECONDS }
        : { "stale-date": timestamp + ACTIVITY_STALE_SECONDS }),
    };
    return {
      token,
      topic: `${APNS_TOPIC}.push-type.liveactivity`,
      type: "liveactivity",
      priority: event === "start" ? 10 : 5,
      body: JSON.stringify({ aps }),
    };
  }
  if (kind === "wake") {
    return { token, topic: APNS_TOPIC, type: "background", priority: 5, body: '{"aps":{"content-available":1}}' };
  }
  const aps = { alert: { title: "Bosun", body: BANNERS[kind] }, sound: "default" };
  return { token, topic: APNS_TOPIC, type: "alert", priority: 10, body: JSON.stringify({ aps }) };
}

function error(status: number, code: string, headers?: HeadersInit): Response {
  return Response.json({ error: code }, { status, ...(headers && { headers }) });
}

async function readBody(request: Request): Promise<string | undefined> {
  const bytes = new Uint8Array(MAX_REQUEST_BYTES);
  const reader = request.body?.getReader();
  if (!reader) return "";
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > bytes.byteLength) {
        void reader.cancel().catch(() => {});
        return;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
}

function credentialDigest(credential: string): Buffer | undefined {
  if (credential.length === 43 && isBase64url(credential)) {
    return Bun.CryptoHasher.hash("sha256", credential);
  }
}

type Bucket = { remaining: number; at: number };
type Credential = { digest: Buffer; bucket: Bucket };

function loadRelays(config: unknown, at: number, existing: Map<string, Bucket>): Credential[] {
  const invalid = () => new Error("Invalid relay credentials file");
  if (!Array.isArray(config) || config.length === 0) throw invalid();
  const ids = new Set<string>();
  const digests = new Set<string>();
  const credentials: Credential[] = [];
  const validated = new Map<string, Bucket>();
  for (const relay of config as unknown[]) {
    if (!relay || typeof relay !== "object" || Object.keys(relay).length !== 2) throw invalid();
    const { id, credentials: values } = relay as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > 64 || /[^A-Za-z0-9_-]/.test(id) ||
        ids.has(id) || !Array.isArray(values) || values.length === 0) throw invalid();
    ids.add(id);
    const bucket = existing.get(id) ?? { remaining: RELAY_BURST, at };
    validated.set(id, bucket);
    for (const value of values as unknown[]) {
      const digest = typeof value === "string" ? credentialDigest(value) : undefined;
      if (!digest) throw invalid();
      const key = digest.toString("hex");
      if (digests.has(key)) throw invalid();
      digests.add(key);
      credentials.push({ digest, bucket });
    }
  }
  for (const [id, bucket] of validated) existing.set(id, bucket);
  return credentials;
}

function authenticate(authorization: string, credentials: Credential[]): Bucket | undefined {
  const digest = /^bearer /i.test(authorization) ? credentialDigest(authorization.slice(7)) : undefined;
  if (!digest) return;
  let authenticated: Bucket | undefined;
  // Always compare every configured digest for syntactically valid credentials.
  for (const candidate of credentials) {
    if (timingSafeEqual(digest, candidate.digest)) authenticated = candidate.bucket;
  }
  return authenticated;
}

function tokenLimiter() {
  const attempts = new Map<string, number[]>();
  return (token: string, at: number): number => {
    const cutoff = at - TOKEN_WINDOW_MS;
    // Insertion order follows the latest admitted attempt per digest.
    for (const [digest, timestamps] of attempts) {
      if (timestamps.at(-1)! > cutoff) break;
      attempts.delete(digest);
    }
    const digest = Bun.CryptoHasher.hash("sha256", token, "hex");
    const recent = attempts.get(digest)?.filter((timestamp) => timestamp > cutoff) ?? [];
    if (recent.length >= TOKEN_LIMIT) return Math.ceil((recent[0]! - cutoff) / 1000);
    recent.push(at);
    attempts.delete(digest);
    attempts.set(digest, recent);
    return 0;
  };
}

function rateLimited(retryAfter: number): Response {
  return error(429, "rate_limited", { "Retry-After": String(retryAfter) });
}

export function createPushGateway({
  relays, send, sendFcm, sendWeb, allowLoopbackWebPush = false, now = Date.now, monotonicNow = () => performance.now(),
}: {
  relays: unknown;
  send?: ApnsTransport;
  sendFcm?: FcmTransport;
  sendWeb?: WebPushTransport;
  allowLoopbackWebPush?: boolean;
  now?: () => number;
  monotonicNow?: () => number;
}) {
  const buckets = new Map<string, Bucket>();
  let credentials = loadRelays(relays, monotonicNow(), buckets);
  const limitToken = tokenLimiter();

  async function fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/push" || url.search) return error(404, "not_found");
    if (request.method !== "POST") return error(405, "method_not_allowed", { Allow: "POST" });

    const bucket = authenticate(request.headers.get("authorization") ?? "", credentials);
    if (!bucket) return error(401, "unauthorized", { "WWW-Authenticate": "Bearer" });

    const at = monotonicNow();
    bucket.remaining = Math.min(RELAY_BURST, bucket.remaining + (at - bucket.at) / RELAY_REFILL_MS);
    bucket.at = at;
    if (bucket.remaining < 1) return rateLimited(1);
    bucket.remaining -= 1;

    const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") return error(415, "unsupported_media_type");
    if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) return error(413, "payload_too_large");

    let push: PushRequest | undefined;
    try {
      const body = await readBody(request);
      if (body === undefined) return error(413, "payload_too_large");
      push = parsePushRequest(body, allowLoopbackWebPush);
    } catch {
      return error(400, "invalid_request");
    }
    if (!push) return error(400, "invalid_request");

    const targetKey = push.provider === "web" ? `web:${push.endpoint}` : `${push.provider ?? "apns"}:${push.token}`;
    const retryAfter = limitToken(targetKey, monotonicNow());
    if (retryAfter) return rateLimited(retryAfter);
    try {
      if (push.provider === "web") {
        const payload = JSON.stringify({
          v: 0,
          kind: push.kind,
          title: "Bosun",
          body: push.kind === "wake" ? WEB_WAKE_BODY : BANNERS[push.kind],
        });
        const result = await sendWeb?.({
          endpoint: push.endpoint,
          p256dh: push.p256dh,
          auth: push.auth,
          kind: push.kind,
          payload,
        });
        if (result === "accepted") return new Response(null, { status: 204 });
        if (result === "invalid_token") return error(410, "invalid_token");
        if (typeof result === "object") return rateLimited(result.retryAfterSeconds);
      } else if (push.provider === "fcm") {
        const result = await sendFcm?.(push);
        if (result === "accepted") return new Response(null, { status: 204 });
        if (result === "invalid_token") return error(410, "invalid_token");
        if (typeof result === "object") return rateLimited(result.retryAfterSeconds);
      } else if (send) {
        const apns = notification(push, now());
        if (Buffer.byteLength(apns.body) > MAX_APNS_BYTES) return error(413, "payload_too_large");
        const { status, reason } = await send(apns);
        if (status === 200) return new Response(null, { status: 204 });
        if (status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))) {
          return error(410, "invalid_token");
        }
      }
    } catch {
      // Transport errors can include request headers and device tokens.
    }
    return error(503, "delivery_unavailable");
  }
  return Object.assign(fetch, {
    reloadRelays(next: unknown) {
      credentials = loadRelays(next, monotonicNow(), buckets);
    },
  });
}
