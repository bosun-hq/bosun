// Direct in-process push delivery service for bosun-api (APNs, FCM, and Web Push).
import type { PushDelivery } from "@bosun/identity";
import { readPrivateSecretFile } from "../secret-file.ts";
import { createApnsTransport, type ApnsEnvironment, type ApnsNotification, type ApnsTransport } from "./apns.ts";
import { createFcmTransport, type FcmMessage, type FcmTransport } from "./fcm.ts";
import {
  createWebPushTransport,
  isVapidSubject,
  isWebPushAuth,
  isWebPushEndpoint,
  isWebPushP256dh,
  parseVapidPrivateKey,
  type WebPushTransport,
} from "./webpush.ts";

const MAX_APNS_BYTES = 4096;
const APNS_TOPIC = "dev.bosun.client";
const ACTIVITY_DISMISS_SECONDS = 180;
const ACTIVITY_STALE_SECONDS = 240;
// These unpadded lengths decode to exactly 768, 1536, or 2688 opaque bytes.
const SEALED_LENGTHS = new Set([1024, 2048, 3584]);
// These limits protect the providers from a runaway process. Each replica counts for itself, so the total grows with
// the number of replicas. What an account may send is counted once for all replicas in RelayPush.
const SERVICE_BURST = 60;
const SERVICE_REFILL_MS = 1000;
const TOKEN_LIMIT = 10;
const TOKEN_WINDOW_MS = 60_000;

export const PUSH_BANNERS = {
  approval: "A task needs your approval",
  task: "A task needs your attention",
  usage_limited: "A thread paused at its usage limit",
  usage_resumed: "Usage reset, paused work continued",
  usage_stopped: "Auto-continue stopped",
  device_join: "A new device wants to join your account",
  account_recovery: "A device was added to your account using a recovery key",
} as const;
const WEB_WAKE_BODY = "New activity in Bosun";

export type PushDeliveryResult = "accepted" | "invalid_token" | "rejected" | "retry" | { retryAfterMs: number };

export interface PushCapabilities {
  readonly apns: boolean;
  readonly fcm: boolean;
  readonly web: boolean;
  readonly webPushPublicKey?: string;
}

export interface PushService {
  readonly capabilities: PushCapabilities;
  deliver(delivery: PushDelivery): Promise<PushDeliveryResult>;
}

/** Legacy standalone push-gateway variables removed when push moved in-process into bosun-api. */
export const LEGACY_PUSH_GATEWAY_ENV_VARS = [
  "BOSUN_ACCOUNT_PUSH_URL",
  "BOSUN_ACCOUNT_PUSH_CREDENTIAL_FILE",
  "BOSUN_API_PUSH_URL",
  "BOSUN_API_PUSH_CREDENTIAL_FILE",
  "BOSUN_RELAY_PUSH_URL",
  "BOSUN_RELAY_PUSH_CREDENTIAL_FILE",
  "BOSUN_PUSH_RELAY_CREDENTIALS_FILE",
  "BOSUN_PUSH_HOST",
  "BOSUN_PUSH_PORT",
  "BOSUN_ACCOUNT_PUSH_FCM",
  "BOSUN_API_PUSH_FCM",
  "BOSUN_ACCOUNT_PUSH_WEB",
  "BOSUN_API_PUSH_WEB",
] as const;

type ApnsDelivery =
  | { token: string; kind: "wake" | keyof typeof PUSH_BANNERS }
  | { token: string; kind: "activity"; event: "start" | "update" | "end"; sealed: string };

type WebPushDelivery = {
  provider: "web";
  endpoint: string;
  p256dh: string;
  auth: string;
  kind: "wake" | keyof typeof PUSH_BANNERS;
};

type ValidatedDelivery =
  | (ApnsDelivery & { provider?: undefined })
  | (FcmMessage & { provider: "fcm" })
  | WebPushDelivery;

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

function validateDelivery(value: unknown, allowLoopbackWebPush: boolean): ValidatedDelivery | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter(k => record[k] !== undefined);
  const { token, kind, event, sealed, provider, endpoint, p256dh, auth } = record;
  const notice = kind === "wake" || (typeof kind === "string" && Object.hasOwn(PUSH_BANNERS, kind))
    ? kind as "wake" | keyof typeof PUSH_BANNERS
    : undefined;

  if (provider === "web") {
    if (
      keys.length === 5 &&
      notice &&
      isWebPushEndpoint(endpoint, { allowLoopback: allowLoopbackWebPush }) &&
      isWebPushP256dh(p256dh) &&
      isWebPushAuth(auth)
    ) {
      return { provider, endpoint, p256dh, auth, kind: notice };
    }
    return;
  }

  if (typeof token !== "string") return;
  const bundle = typeof sealed === "string" && SEALED_LENGTHS.has(sealed.length) && isBase64url(sealed)
    ? sealed
    : undefined;

  if (provider === "fcm") {
    if (!/^[!-~]{1,2048}$/.test(token)) return;
    if (kind === "activity" && keys.length === 4 && bundle) return { provider, token, kind, sealed: bundle };
    if (keys.length === 3 && notice) return { provider, token, kind: notice };
    return;
  }

  if (provider !== undefined || !/^(?:[a-f0-9]{2}){1,256}$/.test(token)) return;
  if (
    kind === "activity" &&
    keys.length === 4 &&
    (event === "start" || event === "update" || event === "end") &&
    bundle
  ) {
    return { token, kind, event, sealed: bundle };
  }
  if (keys.length === 2 && notice) return { token, kind: notice };
}

function apnsNotification(push: ApnsDelivery, now: number): ApnsNotification {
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
  const aps = { alert: { title: "Bosun", body: PUSH_BANNERS[kind] }, sound: "default" };
  return { token, topic: APNS_TOPIC, type: "alert", priority: 10, body: JSON.stringify({ aps }) };
}

function tokenLimiter() {
  const attempts = new Map<string, number[]>();
  return (targetKey: string, at: number): number => {
    const cutoff = at - TOKEN_WINDOW_MS;
    for (const [digest, timestamps] of attempts) {
      if (timestamps.at(-1)! > cutoff) break;
      attempts.delete(digest);
    }
    const digest = Bun.CryptoHasher.hash("sha256", targetKey, "hex");
    const recent = attempts.get(digest)?.filter(timestamp => timestamp > cutoff) ?? [];
    if (recent.length >= TOKEN_LIMIT) return Math.ceil((recent[0]! - cutoff) / 1000);
    recent.push(at);
    attempts.delete(digest);
    attempts.set(digest, recent);
    return 0;
  };
}

export function createPushService({
  sendApns,
  sendFcm,
  sendWeb,
  webPushPublicKey,
  allowLoopbackWebPush = false,
  now = Date.now,
  monotonicNow = () => performance.now(),
  burst = SERVICE_BURST,
  refillMs = SERVICE_REFILL_MS,
}: {
  sendApns?: ApnsTransport;
  sendFcm?: FcmTransport;
  sendWeb?: WebPushTransport;
  webPushPublicKey?: string;
  allowLoopbackWebPush?: boolean;
  now?: () => number;
  monotonicNow?: () => number;
  burst?: number;
  refillMs?: number;
}): PushService {
  if (webPushPublicKey !== undefined && !isWebPushP256dh(webPushPublicKey)) {
    throw new Error("Invalid Web Push VAPID public key");
  }
  if (sendWeb && !webPushPublicKey) {
    throw new Error("Web Push transport requires its derived VAPID public key");
  }

  const capabilities: PushCapabilities = Object.freeze({
    apns: Boolean(sendApns),
    fcm: Boolean(sendFcm),
    web: Boolean(sendWeb && webPushPublicKey),
    ...(sendWeb && webPushPublicKey ? { webPushPublicKey } : {}),
  });

  const bucket = { remaining: burst, at: monotonicNow() };
  const limitToken = tokenLimiter();

  async function deliver(raw: PushDelivery): Promise<PushDeliveryResult> {
    const push = validateDelivery(raw, allowLoopbackWebPush);
    if (!push) return "rejected";

    if (push.provider === "web" && !sendWeb) return "rejected";
    if (push.provider === "fcm" && !sendFcm) return "rejected";
    if (push.provider === undefined && !sendApns) return "rejected";

    const at = monotonicNow();
    bucket.remaining = Math.min(burst, bucket.remaining + Math.max(0, at - bucket.at) / refillMs);
    bucket.at = at;
    if (bucket.remaining < 1) return { retryAfterMs: refillMs };

    const targetKey = push.provider === "web" ? `web:${push.endpoint}` : `${push.provider ?? "apns"}:${push.token}`;
    const retryAfterSeconds = limitToken(targetKey, at);
    if (retryAfterSeconds > 0) return { retryAfterMs: retryAfterSeconds * 1000 };
    bucket.remaining -= 1;

    try {
      if (push.provider === "web") {
        const payload = JSON.stringify({
          v: 0,
          kind: push.kind,
          title: "Bosun",
          body: push.kind === "wake" ? WEB_WAKE_BODY : PUSH_BANNERS[push.kind],
        });
        const result = await sendWeb!({
          endpoint: push.endpoint,
          p256dh: push.p256dh,
          auth: push.auth,
          kind: push.kind,
          payload,
        });
        if (result === "accepted" || result === "invalid_token") return result;
        if (typeof result === "object") return { retryAfterMs: result.retryAfterSeconds * 1000 };
        return "retry";
      }

      if (push.provider === "fcm") {
        const result = await sendFcm!(
          push.kind === "activity"
            ? { token: push.token, kind: push.kind, sealed: push.sealed }
            : { token: push.token, kind: push.kind },
        );
        if (result === "accepted" || result === "invalid_token") return result;
        if (typeof result === "object") return { retryAfterMs: result.retryAfterSeconds * 1000 };
        return "retry";
      }

      const notification = apnsNotification(push, now());
      if (Buffer.byteLength(notification.body) > MAX_APNS_BYTES) return "rejected";
      const { status, reason } = await sendApns!(notification);
      if (status === 200) return "accepted";
      if (status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"))) {
        return "invalid_token";
      }
      return "retry";
    } catch {
      // Transport errors can include request headers, credentials, and device tokens.
      return "retry";
    }
  }

  return { capabilities, deliver };
}

/**
 * Loads the optional in-process push service for `bosun-api` directly from mounted
 * provider credential files. Returns `undefined` cleanly when no push provider is
 * configured. Fails fast with non-secret diagnostics when legacy push-gateway
 * settings or partial/invalid provider configurations are supplied.
 */
export async function loadPushServiceFromEnv(
  env: Record<string, string | undefined> = Bun.env,
  {
    allowLoopbackWebPush = false,
    createApns = createApnsTransport,
    createFcm = createFcmTransport,
    createWeb = createWebPushTransport,
    onAuthorizationFailure = provider => {
      if (provider === "fcm") {
        console.error("bosun-api FCM authorization failed. Check the mounted identity and project permissions.");
      } else {
        console.error("bosun-api Web Push VAPID authorization failed. Check the mounted VAPID key and subject.");
      }
    },
  }: {
    allowLoopbackWebPush?: boolean;
    createApns?: typeof createApnsTransport;
    createFcm?: typeof createFcmTransport;
    createWeb?: typeof createWebPushTransport;
    onAuthorizationFailure?: (provider: "fcm" | "web") => void;
  } = {},
): Promise<PushService | undefined> {
  const legacySupplied = LEGACY_PUSH_GATEWAY_ENV_VARS.filter(key => env[key] !== undefined);
  if (legacySupplied.length > 0) {
    throw new Error(
      `Push delivery runs in-process inside bosun-api; remove legacy push gateway variables: ${legacySupplied.join(", ")}. ` +
      "Mount provider credential files directly (BOSUN_PUSH_APNS_*, BOSUN_PUSH_FCM_CREDENTIALS_FILE, BOSUN_PUSH_VAPID_*).",
    );
  }

  const rawEnv = env.BOSUN_PUSH_APNS_ENVIRONMENT;
  const environment = (rawEnv ?? "production") as ApnsEnvironment;
  if (environment !== "production" && environment !== "sandbox") {
    throw new Error("BOSUN_PUSH_APNS_ENVIRONMENT must be production or sandbox");
  }

  const apnsKeyVar = env.BOSUN_PUSH_APNS_KEY_FILE;
  const apnsKeyIdVar = env.BOSUN_PUSH_APNS_KEY_ID_FILE;
  const apnsTeamIdVar = env.BOSUN_PUSH_APNS_TEAM_ID_FILE;
  const anyApns = apnsKeyVar !== undefined || apnsKeyIdVar !== undefined || apnsTeamIdVar !== undefined;
  let sendApns: ApnsTransport | undefined;
  if (anyApns) {
    const missing = [
      ...(apnsKeyVar ? [] : ["BOSUN_PUSH_APNS_KEY_FILE"]),
      ...(apnsKeyIdVar ? [] : ["BOSUN_PUSH_APNS_KEY_ID_FILE"]),
      ...(apnsTeamIdVar ? [] : ["BOSUN_PUSH_APNS_TEAM_ID_FILE"]),
    ];
    if (missing.length > 0) {
      throw new Error(`Incomplete APNs configuration; missing: ${missing.join(", ")}`);
    }
    sendApns = await createApns({
      environment,
      pem: await readPrivateSecretFile("BOSUN_PUSH_APNS_KEY_FILE", true, env),
      keyId: await readPrivateSecretFile("BOSUN_PUSH_APNS_KEY_ID_FILE", false, env),
      teamId: await readPrivateSecretFile("BOSUN_PUSH_APNS_TEAM_ID_FILE", false, env),
    });
  }

  let sendFcm: FcmTransport | undefined;
  if (env.BOSUN_PUSH_FCM_CREDENTIALS_FILE !== undefined) {
    const rawFcm = await readPrivateSecretFile("BOSUN_PUSH_FCM_CREDENTIALS_FILE", true, env);
    let parsedFcm: unknown;
    try {
      parsedFcm = JSON.parse(rawFcm);
    } catch {
      throw new Error("Invalid JSON in credential file configured by BOSUN_PUSH_FCM_CREDENTIALS_FILE");
    }
    sendFcm = await createFcm(parsedFcm, {
      onAuthorizationFailure: () => onAuthorizationFailure("fcm"),
    });
  }

  const vapidKeyVar = env.BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE;
  const vapidSubject = env.BOSUN_PUSH_VAPID_SUBJECT?.trim();
  const explicitPubKeyVars = [
    "BOSUN_API_WEB_PUSH_PUBLIC_KEY",
    "BOSUN_ACCOUNT_WEB_PUSH_PUBLIC_KEY",
    "BOSUN_PUSH_VAPID_PUBLIC_KEY",
  ].filter(key => env[key] !== undefined);

  const anyWeb = vapidKeyVar !== undefined || env.BOSUN_PUSH_VAPID_SUBJECT !== undefined;
  let sendWeb: WebPushTransport | undefined;
  let webPushPublicKey: string | undefined;
  if (anyWeb) {
    if (!vapidKeyVar || !vapidSubject) {
      throw new Error("Both BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE and BOSUN_PUSH_VAPID_SUBJECT are required for Web Push");
    }
    if (!isVapidSubject(vapidSubject)) {
      throw new Error("Invalid BOSUN_PUSH_VAPID_SUBJECT");
    }
    const rawPrivateKey = await readPrivateSecretFile("BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE", false, env);
    const derived = parseVapidPrivateKey(rawPrivateKey);
    for (const pubVar of explicitPubKeyVars) {
      const value = env[pubVar]?.trim();
      if (!value || !isWebPushP256dh(value) || value !== derived.publicKey) {
        throw new Error(`${pubVar} does not match the public key derived from BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE`);
      }
    }
    webPushPublicKey = derived.publicKey;
    sendWeb = createWeb(
      { privateKey: rawPrivateKey, subject: vapidSubject },
      {
        allowLoopback: allowLoopbackWebPush,
        onAuthorizationFailure: () => onAuthorizationFailure("web"),
      },
    );
  } else if (explicitPubKeyVars.length > 0) {
    throw new Error(
      `Web Push cannot be enabled with only ${explicitPubKeyVars.join(", ")}; ` +
      "mount BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE and set BOSUN_PUSH_VAPID_SUBJECT (the public key is derived automatically).",
    );
  }

  if (!sendApns && !sendFcm && !sendWeb) return undefined;

  return createPushService({
    ...(sendApns && { sendApns }),
    ...(sendFcm && { sendFcm }),
    ...(sendWeb && webPushPublicKey && { sendWeb, webPushPublicKey }),
    allowLoopbackWebPush,
  });
}
