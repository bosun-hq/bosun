import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BetterUploadBlobClient, BetterUploadHttpError } from "@bosun/crypto";
import {
  addEntry,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  type DeviceIdentity,
  type PushDelivery,
} from "@bosun/identity";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "../access-fixture.ts";
import { startRelay, VAPID_PUBLIC_KEY_PATH } from "../server.ts";
import type { ApnsNotification, ApnsTransport } from "./apns.ts";
import type { FcmMessage } from "./fcm.ts";
import { createPushService, loadPushServiceFromEnv, PUSH_BANNERS, type PushDeliveryResult } from "./service.ts";
import { parseVapidPrivateKey, type WebPushMessage } from "./webpush.ts";

const APNS_TOKEN = "a1".repeat(32);
const NOW = 1780000000000;
const ACTIVITY = {
  token: APNS_TOKEN,
  kind: "activity" as const,
  event: "update" as const,
  sealed: Buffer.alloc(768).toString("base64url"),
};
const WEB_ENDPOINT = "https://web.push.apple.com/QBS-inproc-test-1";
const WEB_P256DH = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const WEB_AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

function generateVapidPem(): { pem: string; publicKey: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { pem, publicKey: parseVapidPrivateKey(pem).publicKey };
}

function generateRsaPem(): string {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

async function openDeviceWs(wsUrl: string, account: string, device: DeviceIdentity) {
  const ws = new WebSocket(wsUrl);
  const queue: Record<string, unknown>[] = [];
  let waiter: ((msg: Record<string, unknown>) => void) | undefined;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(String(data)) as Record<string, unknown>;
    if (waiter) {
      const resolve = waiter;
      waiter = undefined;
      resolve(msg);
    } else {
      queue.push(msg);
    }
  };
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("ws open failed"));
  });
  const next = () => queue.length
    ? Promise.resolve(queue.shift()!)
    : new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws receive timeout")), 5_000);
      waiter = msg => { clearTimeout(timer); resolve(msg); };
    });
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  send({ v: 0, t: "hello", mode: "device", account, device: device.device });
  const challenge = await next();
  expect(challenge.t).toBe("challenge");
  send(relayAuthResponse(challenge, wsUrl, account, device.device, device.sign.seed, "device"));
  const welcome = await next();
  expect(welcome.t).toBe("welcome");
  const nextOf = async (type: string) => {
    for (;;) {
      const msg = await next();
      if (msg.t === type) return msg;
    }
  };
  return { welcome, send, next, nextOf, close: () => ws.close() };
}

async function enrollAccountWithClientAndMachine(relay: ReturnType<typeof startRelay>, auth: ReturnType<typeof testAccountAuth>) {
  const request = webRequests(relay);
  const signIn = await emailSignIn(request, auth.sent, "push-cap@example.test");
  const cookie = sessionCookie(signIn);
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  const genesis = genesisEntry(keys, joinRequest(client, keys.account), Date.now());
  list.append(genesis);
  const created = await request("/v0/accounts", genesis, { headers: { cookie } });
  expect(created.status).toBe(201);

  const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
  const clientWs = await openDeviceWs(wsUrl, keys.account, client);
  const addMachine = addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), Date.now());
  list.append(addMachine);
  clientWs.send(addMachine);
  await clientWs.nextOf("dev_appended");
  const machineWs = await openDeviceWs(wsUrl, keys.account, machine);
  return { keys, client, machine, cookie, request, clientWs, machineWs };
}

describe("in-process PushService delivery", () => {
  test("sends APNs silent wake, fixed banners, and ActivityKit payloads with strict size bounds", async () => {
    const sent: ApnsNotification[] = [];
    const service = createPushService({
      now: () => NOW,
      monotonicNow: () => 1,
      sendApns: async n => { sent.push(n); return { status: 200 }; },
    });
    expect(service.capabilities).toEqual({ apns: true, fcm: false, web: false });

    expect(await service.deliver({ token: APNS_TOKEN, kind: "wake" })).toBe("accepted");
    expect(sent.shift()).toEqual({
      token: APNS_TOKEN,
      topic: "dev.bosun.client",
      type: "background",
      priority: 5,
      body: JSON.stringify({ aps: { "content-available": 1 } }),
    });

    for (const [kind, body] of Object.entries(PUSH_BANNERS)) {
      expect(await service.deliver({ token: APNS_TOKEN, kind: kind as keyof typeof PUSH_BANNERS })).toBe("accepted");
      expect(sent.shift()).toEqual({
        token: APNS_TOKEN,
        topic: "dev.bosun.client",
        type: "alert",
        priority: 10,
        body: JSON.stringify({ aps: { alert: { title: "Bosun", body }, sound: "default" } }),
      });
    }

    // ActivityKit start/update/end across all three padded buckets (768, 1536, 2688)
    const timestamp = NOW / 1000;
    for (const bytes of [768, 1536, 2688]) {
      const sealed = Buffer.alloc(bytes, 251).toString("base64url");
      const token = `${bytes.toString(16).padStart(4, "0")}${"ab".repeat(30)}`;
      for (const [event, metadata] of [
        ["start", {
          "attributes-type": "BosunActivityAttributes",
          attributes: {},
          alert: { title: "Bosun", body: "Bosun activity started" },
          "stale-date": timestamp + 240,
        }],
        ["update", { "stale-date": timestamp + 240 }],
        ["end", { "dismissal-date": timestamp + 180 }],
      ] as const) {
        expect(await service.deliver({ token, kind: "activity", event, sealed })).toBe("accepted");
        const output = sent.shift()!;
        expect(Buffer.byteLength(output.body)).toBeLessThanOrEqual(4096);
        expect(output).toMatchObject({
          token,
          type: "liveactivity",
          topic: "dev.bosun.client.push-type.liveactivity",
          priority: event === "start" ? 10 : 5,
        });
        expect(JSON.parse(output.body)).toEqual({
          aps: { timestamp, event, "content-state": { sealed }, ...metadata },
        });
      }
    }
  });

  test("validates delivery shapes, isolates unconfigured providers, and maps permanent vs transient errors without leaking secrets", async () => {
    const sentFcm: FcmMessage[] = [];
    const sentWeb: WebPushMessage[] = [];
    const { publicKey } = generateVapidPem();

    // FCM + Web only (NO APNs)
    const service = createPushService({
      monotonicNow: () => 1,
      sendFcm: async m => {
        sentFcm.push(m);
        if (m.token === "revoked") return "invalid_token";
        if (m.token === "slow") return { retryAfterSeconds: 45 };
        return "accepted";
      },
      sendWeb: async m => {
        sentWeb.push(m);
        if (m.endpoint.endsWith("/gone")) return "invalid_token";
        if (m.endpoint.endsWith("/slow")) return { retryAfterSeconds: 30 };
        if (m.endpoint.endsWith("/down")) return "unavailable";
        return "accepted";
      },
      webPushPublicKey: publicKey,
    });
    expect(service.capabilities).toEqual({ apns: false, fcm: true, web: true, webPushPublicKey: publicKey });

    // Unconfigured APNs delivery is rejected without calling any transport
    expect(await service.deliver({ token: APNS_TOKEN, kind: "wake" })).toBe("rejected");

    // Malformed / unexpected fields / loopback SSRF endpoints are rejected
    for (const invalid of [
      { token: "not-hex!", kind: "wake" },
      { provider: "fcm", token: "has space", kind: "wake" },
      { provider: "fcm", token: "valid", kind: "wake", title: "secret-leak" },
      { provider: "fcm", token: "valid", kind: "activity", sealed: "short" },
      { provider: "web", endpoint: "http://127.0.0.1:9999/push", p256dh: WEB_P256DH, auth: WEB_AUTH, kind: "wake" },
      { provider: "web", endpoint: "https://10.0.0.1/push", p256dh: WEB_P256DH, auth: WEB_AUTH, kind: "wake" },
      { provider: "web", endpoint: WEB_ENDPOINT, p256dh: "bad", auth: WEB_AUTH, kind: "wake" },
      { provider: "web", endpoint: WEB_ENDPOINT, p256dh: WEB_P256DH, auth: "short", kind: "wake" },
    ]) {
      expect(await service.deliver(invalid as unknown as PushDelivery)).toBe("rejected");
    }

    // Valid FCM & Web deliveries + error mappings
    expect(await service.deliver({ provider: "fcm", token: "revoked", kind: "wake" })).toBe("invalid_token");
    expect(await service.deliver({ provider: "fcm", token: "slow", kind: "approval" })).toEqual({ retryAfterMs: 45_000 });
    expect(await service.deliver({
      provider: "web", endpoint: WEB_ENDPOINT, p256dh: WEB_P256DH, auth: WEB_AUTH, kind: "approval",
    })).toBe("accepted");
    expect(JSON.parse(sentWeb[0]!.payload)).toEqual({
      v: 0, kind: "approval", title: "Bosun", body: PUSH_BANNERS.approval,
    });
    expect(await service.deliver({
      provider: "web", endpoint: `${WEB_ENDPOINT}/gone`, p256dh: WEB_P256DH, auth: WEB_AUTH, kind: "wake",
    })).toBe("invalid_token");
    expect(await service.deliver({
      provider: "web", endpoint: `${WEB_ENDPOINT}/slow`, p256dh: WEB_P256DH, auth: WEB_AUTH, kind: "wake",
    })).toEqual({ retryAfterMs: 30_000 });
    expect(await service.deliver({
      provider: "web", endpoint: `${WEB_ENDPOINT}/down`, p256dh: WEB_P256DH, auth: WEB_AUTH, kind: "wake",
    })).toBe("retry");

    // APNs error mapping & exception containment (never propagates raw transport error)
    const apnsCases: Array<[ApnsTransport, PushDeliveryResult]> = [
      [async () => ({ status: 410 }), "invalid_token"],
      [async () => ({ status: 400, reason: "BadDeviceToken" }), "invalid_token"],
      [async () => ({ status: 400, reason: "DeviceTokenNotForTopic" }), "invalid_token"],
      [async () => ({ status: 403, reason: "InvalidProviderToken" }), "retry"],
      [async () => ({ status: 500, reason: APNS_TOKEN }), "retry"],
      [async () => { throw new Error(`leak ${APNS_TOKEN}`); }, "retry"],
    ];
    for (const [sendApns, expected] of apnsCases) {
      const s = createPushService({ sendApns });
      expect(await s.deliver({ token: APNS_TOKEN, kind: "wake" })).toBe(expected);
    }
  });

  test("enforces both process-wide burst/refill and provider-scoped per-token rolling limits", async () => {
    let ticks = 0;
    const sentApns: ApnsNotification[] = [];
    const sentFcm: FcmMessage[] = [];
    const service = createPushService({
      now: () => NOW,
      monotonicNow: () => ticks,
      sendApns: async n => { sentApns.push(n); return { status: 200 }; },
      sendFcm: async m => { sentFcm.push(m); return "accepted"; },
    });

    // 10 per-token rolling window on APNs does not block same token string on FCM
    for (let i = 0; i < 10; i++) {
      expect(await service.deliver({ token: APNS_TOKEN, kind: "wake" })).toBe("accepted");
    }
    expect(await service.deliver(ACTIVITY)).toEqual({ retryAfterMs: 60_000 });
    expect(await service.deliver({ provider: "fcm", token: APNS_TOKEN, kind: "wake" })).toBe("accepted");

    // Advance 60s -> per-token slot opens again
    ticks += 60_000;
    expect(await service.deliver({ token: APNS_TOKEN, kind: "wake" })).toBe("accepted");

    // Exhaust global burst (60) across distinct tokens -> throttled for 1s, refills after 1000ms
    const burstService = createPushService({
      monotonicNow: () => ticks,
      sendApns: async () => ({ status: 200 }),
    });
    for (let i = 0; i < 60; i++) {
      const tok = i.toString(16).padStart(2, "0");
      expect(await burstService.deliver({ token: tok, kind: "wake" })).toBe("accepted");
    }
    expect(await burstService.deliver({ token: "fe", kind: "wake" })).toEqual({ retryAfterMs: 1000 });
    ticks += 999;
    expect(await burstService.deliver({ token: "fe", kind: "wake" })).toEqual({ retryAfterMs: 1000 });
    ticks += 1;
    expect(await burstService.deliver({ token: "fe", kind: "wake" })).toBe("accepted");
    expect(sentApns).toHaveLength(11);
    expect(sentFcm).toHaveLength(1);
  });
});

describe("loadPushServiceFromEnv configuration, secret hygiene, and upgrade safety", () => {
  test("returns undefined cleanly when no provider credentials are configured", async () => {
    expect(await loadPushServiceFromEnv({})).toBeUndefined();
    expect(await loadPushServiceFromEnv({ BOSUN_PUSH_APNS_ENVIRONMENT: "production" })).toBeUndefined();
    await expect(loadPushServiceFromEnv({ BOSUN_PUSH_APNS_ENVIRONMENT: "invalid" }))
      .rejects.toThrow("BOSUN_PUSH_APNS_ENVIRONMENT must be production or sandbox");
  });

  test("rejects legacy standalone push gateway variables with clear non-secret diagnostics", async () => {
    const secretMarker = "synthetic-legacy-push-secret-marker-991";
    await expect(loadPushServiceFromEnv({
      BOSUN_ACCOUNT_PUSH_URL: `https://push.example.test/${secretMarker}/v1/push`,
      BOSUN_ACCOUNT_PUSH_CREDENTIAL_FILE: `/tmp/${secretMarker}`,
      BOSUN_PUSH_RELAY_CREDENTIALS_FILE: `/tmp/relays-${secretMarker}`,
      BOSUN_ACCOUNT_PUSH_FCM: "1",
    })).rejects.toThrow(/remove legacy push gateway variables: BOSUN_ACCOUNT_PUSH_URL, BOSUN_ACCOUNT_PUSH_CREDENTIAL_FILE, BOSUN_PUSH_RELAY_CREDENTIALS_FILE, BOSUN_ACCOUNT_PUSH_FCM/);

    try {
      await loadPushServiceFromEnv({
        BOSUN_RELAY_PUSH_URL: `https://${secretMarker}.invalid/v1/push`,
        BOSUN_PUSH_HOST: secretMarker,
        BOSUN_PUSH_PORT: "3001",
      });
      throw new Error("expected rejection");
    } catch (error) {
      const msg = (error as Error).message;
      expect(msg).toContain("BOSUN_RELAY_PUSH_URL");
      expect(msg).toContain("BOSUN_PUSH_HOST");
      expect(msg).toContain("BOSUN_PUSH_PORT");
      expect(msg).not.toContain(secretMarker);
    }

    // Public key alone cannot enable Web Push without private key + subject
    const { publicKey } = generateVapidPem();
    await expect(loadPushServiceFromEnv({
      BOSUN_ACCOUNT_WEB_PUSH_PUBLIC_KEY: publicKey,
    })).rejects.toThrow(/BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE and set BOSUN_PUSH_VAPID_SUBJECT/);
  });

  test("enforces private file permissions, derives VAPID public key automatically, and never leaks secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-api-push-env-"));
    try {
      const { pem: vapidPem, publicKey: expectedVapidPub } = generateVapidPem();
      const { pem: apnsPem } = generateVapidPem();
      const fcmPem = generateRsaPem();

      const vapidKeyPath = join(dir, "vapid.pem");
      writeFileSync(vapidKeyPath, vapidPem);
      chmodSync(vapidKeyPath, 0o644); // World-readable must be rejected!

      try {
        await loadPushServiceFromEnv({
          BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE: vapidKeyPath,
          BOSUN_PUSH_VAPID_SUBJECT: "mailto:ops@bosun.test",
        });
        throw new Error("expected permission failure");
      } catch (error) {
        const msg = (error as Error).message;
        expect(msg).toContain("BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE");
        expect(msg).toContain("private");
        expect(msg).not.toContain(vapidKeyPath);
        expect(msg).not.toContain("PRIVATE KEY");
      }

      // Fix permissions to 0600 -> loads Web Push cleanly and derives public key
      chmodSync(vapidKeyPath, 0o600);
      const webOnly = await loadPushServiceFromEnv({
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_ORIGIN: "http://127.0.0.1:3000",
        BOSUN_WEB_ORIGINS: "http://localhost:5173",
        BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE: vapidKeyPath,
        BOSUN_PUSH_VAPID_SUBJECT: "mailto:ops@bosun.test",
      });
      expect(webOnly?.capabilities).toEqual({
        apns: false,
        fcm: false,
        web: true,
        webPushPublicKey: expectedVapidPub,
      });
      // Dev/CORS loopback settings MUST NOT enable loopback Web Push endpoints in runtime mode
      expect(await webOnly!.deliver({
        provider: "web",
        endpoint: "http://127.0.0.1:9999/push",
        p256dh: WEB_P256DH,
        auth: WEB_AUTH,
        kind: "wake",
      })).toBe("rejected");

      // Mismatched explicit public key is rejected cleanly
      const otherPub = generateVapidPem().publicKey;
      await expect(loadPushServiceFromEnv({
        BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE: vapidKeyPath,
        BOSUN_PUSH_VAPID_SUBJECT: "mailto:ops@bosun.test",
        BOSUN_API_WEB_PUSH_PUBLIC_KEY: otherPub,
      })).rejects.toThrow("does not match the public key derived from BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE");

      // Load all three optional providers simultaneously from private 0600 files
      const apnsKeyPath = join(dir, "apns.p8");
      const apnsKeyIdPath = join(dir, "apns-kid");
      const apnsTeamIdPath = join(dir, "apns-team");
      const fcmCredPath = join(dir, "fcm.json");
      writeFileSync(apnsKeyPath, apnsPem);
      writeFileSync(apnsKeyIdPath, "AB12CD34EF\n");
      writeFileSync(apnsTeamIdPath, "1234567890\n");
      writeFileSync(fcmCredPath, JSON.stringify({
        type: "service_account",
        project_id: "bosun-test-project",
        client_email: "push@bosun-test-project.iam.gserviceaccount.com",
        private_key: fcmPem,
      }));
      for (const p of [apnsKeyPath, apnsKeyIdPath, apnsTeamIdPath, fcmCredPath]) chmodSync(p, 0o600);

      const allThree = await loadPushServiceFromEnv({
        BOSUN_PUSH_APNS_ENVIRONMENT: "sandbox",
        BOSUN_PUSH_APNS_KEY_FILE: apnsKeyPath,
        BOSUN_PUSH_APNS_KEY_ID_FILE: apnsKeyIdPath,
        BOSUN_PUSH_APNS_TEAM_ID_FILE: apnsTeamIdPath,
        BOSUN_PUSH_FCM_CREDENTIALS_FILE: fcmCredPath,
        BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE: vapidKeyPath,
        BOSUN_PUSH_VAPID_SUBJECT: "mailto:ops@bosun.test",
      });
      expect(allThree?.capabilities).toEqual({
        apns: true,
        fcm: true,
        web: true,
        webPushPublicKey: expectedVapidPub,
      });

      // Incomplete APNs config fails safely naming missing variable(s)
      await expect(loadPushServiceFromEnv({
        BOSUN_PUSH_APNS_KEY_FILE: apnsKeyPath,
      })).rejects.toThrow("Incomplete APNs configuration; missing: BOSUN_PUSH_APNS_KEY_ID_FILE, BOSUN_PUSH_APNS_TEAM_ID_FILE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("bosun-api server capability gating, removed /v1/push route, and legacy compatibility", () => {
  test("returns bosun-api banner, 404 on /v1/push, explicit storage_unavailable when storage disabled, and 404 on login-methods when auth disabled", async () => {
    const relay = startRelay({ dbPath: ":memory:", devToken: "dev-token-123" });
    try {
      await relay.ready;
      const base = `http://127.0.0.1:${relay.port}`;

      const root = await fetch(`${base}/`);
      expect(root.status).toBe(200);
      expect(await root.text()).toBe("bosun-api\n");

      expect((await fetch(`${base}/v1/push`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}/v1/push`, { method: "GET" })).status).toBe(404);
      expect((await fetch(`${base}${VAPID_PUBLIC_KEY_PATH}`)).status).toBe(404);

      // Disabled storage routes return explicit 404 { code: "storage_unavailable" } (never 200 bosun-api!)
      // so installed bosund clients (crates/bosund/src/s3_storage.rs) and TS BetterUploadBlobClient fall back cleanly.
      for (const [method, path] of [
        ["POST", "/v0/upload"],
        ["POST", "/v0/upload/commit"],
        ["POST", "/v0/upload/download"],
        ["PUT", `/v0/blobs/${"a".repeat(64)}`],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ code: "storage_unavailable" });
      }
      const { keys } = createAccount();
      const device = createDevice("machine");
      const blobClient = new BetterUploadBlobClient({
        origin: base,
        account: keys.account,
        device: device.device,
        sign: device.sign.seed,
        allowInsecureLoopback: true,
      });
      try {
        await blobClient.upload(new TextEncoder().encode("disabled-storage-probe"));
        throw new Error("expected storage_unavailable failure");
      } catch (error) {
        expect(error).toBeInstanceOf(BetterUploadHttpError);
        expect((error as BetterUploadHttpError).status).toBe(404);
        expect((error as BetterUploadHttpError).code).toBe("storage_unavailable");
      }

      // Disabled account auth returns 404 on login-methods (so native-login-methods.ts probe returns "unsupported")
      expect((await fetch(`${base}/v0/account/login-methods`)).status).toBe(404);
      expect((await fetch(`${base}/v0/account/login-methods/reauth/email/begin`, { method: "POST" })).status).toBe(404);
    } finally {
      await relay.stop();
    }
  });

  test("Web-only config advertises pushWeb (NOT APNs) to clients while machine push_notify still delivers in-process to Web subscribers", async () => {
    const { publicKey } = generateVapidPem();
    const sentWeb: WebPushMessage[] = [];
    let webResult: "accepted" | "invalid_token" = "accepted";
    const push = createPushService({
      webPushPublicKey: publicKey,
      sendWeb: async msg => {
        sentWeb.push(msg);
        return webResult;
      },
    });
    const auth = testAccountAuth("open");
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: ["http://localhost:5173"],
      push,
    });
    try {
      await relay.ready;
      const { clientWs, machineWs } = await enrollAccountWithClientAndMachine(relay, auth);
      try {
        // Client sees ONLY pushWeb + webPushPublicKey (NO APNs push: true, NO pushFcm)
        expect(clientWs.welcome.push).toBeUndefined();
        expect(clientWs.welcome.pushFcm).toBeUndefined();
        expect(clientWs.welcome.pushWeb).toBe(true);
        expect(clientWs.welcome.webPushPublicKey).toBe(publicKey);

        // Machine sees push: true so bosund connects MachinePush even in Web-only mode!
        expect(machineWs.welcome.push).toBe(true);
        expect(machineWs.welcome.pushWeb).toBe(true);

        // Loopback Web Push subscription endpoints stay rejected even with loopback CORS dev origins configured
        clientWs.send({
          v: 0,
          t: "push_register_web",
          subscription: { endpoint: "http://127.0.0.1:9999/push", p256dh: WEB_P256DH, auth: WEB_AUTH },
        });
        expect(await clientWs.nextOf("error")).toMatchObject({ code: "invalid" });

        // Client APNs & FCM registration rejected; Web Push registration succeeds
        clientWs.send({ v: 0, t: "push_register", notification: APNS_TOKEN, activity: null, update: null });
        expect(await clientWs.nextOf("error")).toMatchObject({ code: "unknown_type" });
        clientWs.send({ v: 0, t: "push_register_fcm", token: "fcm-tok", notices: true, activity: null });
        expect(await clientWs.nextOf("error")).toMatchObject({ code: "unknown_type" });
        clientWs.send({
          v: 0,
          t: "push_register_web",
          subscription: { endpoint: WEB_ENDPOINT, p256dh: WEB_P256DH, auth: WEB_AUTH },
        });
        expect(await clientWs.nextOf("push_registered")).toEqual({ v: 0, t: "push_registered" });

        // Machine sends push_notify -> direct in-process delivery to Web Push transport!
        machineWs.send({ v: 0, t: "push_notify", kind: "approval", id: b64u(new Uint8Array(32).fill(7)) });
        await Bun.sleep(40);
        expect(sentWeb).toHaveLength(1);
        expect(sentWeb[0]!.endpoint).toBe(WEB_ENDPOINT);
        expect(JSON.parse(sentWeb[0]!.payload)).toEqual({
          v: 0, kind: "approval", title: "Bosun", body: PUSH_BANNERS.approval,
        });

        // 410 invalid_token evicts subscription cleanly so a subsequent notify does not deliver
        webResult = "invalid_token";
        machineWs.send({ v: 0, t: "push_notify", kind: "task", id: b64u(new Uint8Array(32).fill(8)) });
        await Bun.sleep(40);
        expect(sentWeb).toHaveLength(2);
        machineWs.send({ v: 0, t: "push_notify", kind: "wake", id: b64u(new Uint8Array(32).fill(9)) });
        await Bun.sleep(40);
        expect(sentWeb).toHaveLength(2);
      } finally {
        clientWs.close();
        machineWs.close();
      }
    } finally {
      await relay.stop();
    }
  });

  test("FCM-only config advertises pushFcm (NOT APNs or Web) to clients while machine push_notify still delivers in-process to FCM", async () => {
    const sentFcm: FcmMessage[] = [];
    const push = createPushService({
      sendFcm: async msg => {
        sentFcm.push(msg);
        return "accepted";
      },
    });
    const auth = testAccountAuth("open");
    const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, push });
    try {
      await relay.ready;
      const { clientWs, machineWs, request } = await enrollAccountWithClientAndMachine(relay, auth);
      try {
        expect((await request(VAPID_PUBLIC_KEY_PATH)).status).toBe(404);
        expect(clientWs.welcome.push).toBeUndefined();
        expect(clientWs.welcome.pushFcm).toBe(true);
        expect(clientWs.welcome.pushWeb).toBeUndefined();
        expect(clientWs.welcome.webPushPublicKey).toBeUndefined();

        // Machine still sees push: true so bosund emits push_notify!
        expect(machineWs.welcome.push).toBe(true);
        expect(machineWs.welcome.pushFcm).toBe(true);

        clientWs.send({ v: 0, t: "push_register", notification: APNS_TOKEN, activity: null, update: null });
        expect(await clientWs.nextOf("error")).toMatchObject({ code: "unknown_type" });
        clientWs.send({ v: 0, t: "push_register_fcm", token: "android-fcm-token-1", notices: true, activity: null });
        expect(await clientWs.nextOf("push_registered")).toEqual({ v: 0, t: "push_registered" });

        machineWs.send({ v: 0, t: "push_notify", kind: "task", id: b64u(new Uint8Array(32).fill(11)) });
        await Bun.sleep(40);
        expect(sentFcm).toEqual([{ token: "android-fcm-token-1", kind: "task" }]);
      } finally {
        clientWs.close();
        machineWs.close();
      }
    } finally {
      await relay.stop();
    }
  });

  test("main.ts supports BOSUN_API_* and legacy BOSUN_ACCOUNT_* settings, fails safely on legacy push gateway vars, and never enables loopback push endpoints in runtime mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bosun-api-main-test-"));
    const mainPath = fileURLToPath(new URL("../main.ts", import.meta.url));
    try {
      const tokenPath = join(dir, "dev-token");
      writeFileSync(tokenPath, "smoke-dev-token-value\n");
      chmodSync(tokenPath, 0o600);

      // 1. Legacy push gateway env vars fail startup fast with non-secret diagnostic
      const secretMarker = "synthetic-gateway-token-abc";
      const badProc = Bun.spawn([process.execPath, "--no-env-file", mainPath], {
        env: {
          BOSUN_SHARED_TOKEN_RELAY: "1",
          BOSUN_API_DEV_TOKEN_FILE: tokenPath,
          BOSUN_ACCOUNT_PUSH_URL: `https://push.invalid/${secretMarker}/v1/push`,
          BOSUN_ACCOUNT_PUSH_CREDENTIAL_FILE: `/nonexistent/${secretMarker}`,
          PORT: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [badCode, badStderr] = await Promise.all([badProc.exited, new Response(badProc.stderr).text()]);
      expect(badCode).not.toBe(0);
      expect(badStderr).toContain("BOSUN_ACCOUNT_PUSH_URL");
      expect(badStderr).toContain("BOSUN_ACCOUNT_PUSH_CREDENTIAL_FILE");
      expect(badStderr).not.toContain(secretMarker);

      // 2. Conflicting BOSUN_API_* and BOSUN_ACCOUNT_* values fail safely without revealing paths
      const conflictProc = Bun.spawn([process.execPath, "--no-env-file", mainPath], {
        env: {
          BOSUN_SHARED_TOKEN_RELAY: "1",
          BOSUN_API_DEV_TOKEN_FILE: tokenPath,
          BOSUN_ACCOUNT_DEV_TOKEN_FILE: join(dir, "other-secret-path"),
          PORT: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [conflictCode, conflictStderr] = await Promise.all([
        conflictProc.exited,
        new Response(conflictProc.stderr).text(),
      ]);
      expect(conflictCode).not.toBe(0);
      expect(conflictStderr).toContain("Conflicting settings for BOSUN_API_DEV_TOKEN_FILE and BOSUN_ACCOUNT_DEV_TOKEN_FILE");
      expect(conflictStderr).not.toContain("other-secret-path");

      // 3. Valid startup with BOSUN_API_* + mounted Web Push private key + dev CORS origin:
      //    - Serves GET /health -> 200 ok, GET / -> 200 bosun-api\n, POST /v1/push -> 404
      //    - Derives and serves GET /v1/push/vapid-public-key automatically
      const { pem: vapidPem, publicKey } = generateVapidPem();
      const vapidKeyPath = join(dir, "vapid.pem");
      writeFileSync(vapidKeyPath, vapidPem);
      chmodSync(vapidKeyPath, 0o600);

      const okProc = Bun.spawn([process.execPath, "--no-env-file", mainPath], {
        env: {
          BOSUN_SHARED_TOKEN_RELAY: "1",
          BOSUN_API_DEV_TOKEN_FILE: tokenPath,
          BOSUN_WEB_ORIGINS: "http://localhost:5173",
          BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE: vapidKeyPath,
          BOSUN_PUSH_VAPID_SUBJECT: "mailto:ops@bosun.test",
          PORT: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const reader = okProc.stdout.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        const line = new TextDecoder().decode(value).trim();
        const { port } = JSON.parse(line) as { ev: string; port: number };
        const base = `http://127.0.0.1:${port}`;
        expect(await (await fetch(`${base}/health`)).text()).toBe("ok");
        expect(await (await fetch(`${base}/`)).text()).toBe("bosun-api\n");
        expect((await fetch(`${base}/v1/push`, { method: "POST" })).status).toBe(404);
        const disabledUpload = await fetch(`${base}/v0/upload`, { method: "POST" });
        expect(disabledUpload.status).toBe(404);
        expect(await disabledUpload.json()).toEqual({ code: "storage_unavailable" });
        const vapidRes = await fetch(`${base}${VAPID_PUBLIC_KEY_PATH}`, {
          headers: { Origin: "http://localhost:5173" },
        });
        expect(vapidRes.status).toBe(200);
        expect(await vapidRes.json()).toEqual({ publicKey });
      } finally {
        okProc.kill("SIGTERM");
        await okProc.exited;
      }

      // 4. Legacy non-gateway BOSUN_ACCOUNT_DEV_TOKEN_FILE + no push credentials starts cleanly with 404 VAPID
      const legacyProc = Bun.spawn([process.execPath, "--no-env-file", mainPath], {
        env: {
          BOSUN_SHARED_TOKEN_RELAY: "1",
          BOSUN_ACCOUNT_DEV_TOKEN_FILE: tokenPath,
          PORT: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const reader = legacyProc.stdout.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        const { port } = JSON.parse(new TextDecoder().decode(value).trim()) as { ev: string; port: number };
        const base = `http://127.0.0.1:${port}`;
        expect(await (await fetch(`${base}/health`)).text()).toBe("ok");
        expect((await fetch(`${base}${VAPID_PUBLIC_KEY_PATH}`)).status).toBe(404);
      } finally {
        legacyProc.kill("SIGTERM");
        await legacyProc.exited;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
