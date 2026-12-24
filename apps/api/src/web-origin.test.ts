import { describe, expect, test } from "bun:test";
import { createAccount, createDevice, genesisEntry, joinRequest, type DeviceIdentity, type PushDelivery } from "@bosun/identity";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { normalizeWebOrigins, parseWebOriginsEnv } from "./cors.ts";
import { startRelay, VAPID_PUBLIC_KEY_PATH } from "./server.ts";

const VALID_VAPID_PUBLIC_KEY =
  "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const VALID_SUBSCRIPTION = {
  endpoint: "https://web.push.apple.com/QBS-web-origin-test",
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};

async function openDeviceWs(wsUrl: string, account: string, device: DeviceIdentity, origin?: string) {
  const ws = origin
    ? new WebSocket(wsUrl, { headers: { Origin: origin } } as unknown as string[])
    : new WebSocket(wsUrl);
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

describe("Web origin allowlist, CORS, and Web Push account integration", () => {
  test("strictly validates BOSUN_WEB_ORIGINS canonical https:// and loopback dev rules", () => {
    expect(parseWebOriginsEnv(undefined, { allowLoopbackHttp: false })).toEqual([]);
    expect(parseWebOriginsEnv("   ", { allowLoopbackHttp: false })).toEqual([]);
    expect(parseWebOriginsEnv("https://app.bosun.dev, https://m.bosun.dev, https://app.bosun.dev", { allowLoopbackHttp: false }))
      .toEqual(["https://app.bosun.dev", "https://m.bosun.dev"]);
    expect(parseWebOriginsEnv("http://localhost:5173, http://127.0.0.1:4173", { allowLoopbackHttp: true }))
      .toEqual(["http://localhost:5173", "http://127.0.0.1:4173"]);

    for (const invalid of [
      "*",
      "https://app.bosun.dev/",
      "https://app.bosun.dev/path",
      "https://app.bosun.dev?x=1",
      "https://app.bosun.dev#hash",
      "https://app.bosun.dev:443",
      "https://APP.bosun.dev",
      "https://user:pass@app.bosun.dev",
      "http://app.bosun.dev",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "ws://app.bosun.dev",
      "https://app.bosun.dev,",
    ]) {
      expect(() => parseWebOriginsEnv(invalid, { allowLoopbackHttp: false })).toThrow();
    }
    expect(() => normalizeWebOrigins(["http://example.com"], { allowLoopbackHttp: true })).toThrow();
  });

  test("preserves default behavior when webOrigins and webPushPublicKey are unset", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });
    try {
      await relay.ready;
      const request = webRequests(relay);
      const providers = await request("/v0/auth/providers", undefined, {
        headers: { Origin: "https://web.example.test" },
      });
      expect(providers.status).toBe(200);
      expect(providers.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(providers.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect((await request(VAPID_PUBLIC_KEY_PATH)).status).toBe(404);
    } finally {
      await relay.stop();
    }
  });

  test("handles CORS preflight, exact-match headers, Better Auth, account routes, VAPID endpoint, and WS origin checks", async () => {
    const auth = testAccountAuth("open");
    const webOrigin = "http://localhost:5173";
    const evilOrigin = "https://evil.example.test";
    const deliveries: PushDelivery[] = [];
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: [webOrigin],
      push: {
        capabilities: { apns: false, fcm: false, web: true, webPushPublicKey: VALID_VAPID_PUBLIC_KEY },
        deliver: async delivery => {
          deliveries.push(delivery);
          return "accepted";
        },
      },
    });
    try {
      await relay.ready;
      const baseUrl = `http://127.0.0.1:${relay.port}`;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const request = webRequests(relay);

      // OPTIONS preflight for allowed webOrigin -> 204 with exact ACAO, ACAC, ACAH, ACAM, Vary: Origin
      const preflight = await fetch(`${baseUrl}/v0/accounts`, {
        method: "OPTIONS",
        headers: {
          Origin: webOrigin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Content-Type, Authorization",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).not.toBe("*");
      expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("POST");
      expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
      expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Content-Type");
      expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
      expect(preflight.headers.get("Vary")).toBe("Origin");

      // Disallowed OPTIONS preflight -> 403 without ACAO
      const badPreflight = await fetch(`${baseUrl}/v0/accounts`, {
        method: "OPTIONS",
        headers: { Origin: evilOrigin, "Access-Control-Request-Method": "POST" },
      });
      expect(badPreflight.status).toBe(403);
      expect(badPreflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(badPreflight.headers.get("Vary")).toBe("Origin");

      // Removed push gateway route returns 404; generic banner identifies bosun-api
      expect((await fetch(`${baseUrl}/v1/push`, { method: "POST", headers: { Origin: webOrigin } })).status).toBe(404);
      const rootBanner = await fetch(`${baseUrl}/`);
      expect(rootBanner.status).toBe(200);
      expect(await rootBanner.text()).toBe("bosun-api\n");

      // GET /v1/push/vapid-public-key returns configured key with CORS headers; POST returns 405
      const vapidRes = await fetch(`${baseUrl}${VAPID_PUBLIC_KEY_PATH}`, { headers: { Origin: webOrigin } });
      expect(vapidRes.status).toBe(200);
      expect(vapidRes.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      expect(vapidRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(vapidRes.headers.get("Vary")).toBe("Origin");
      expect(await vapidRes.json()).toEqual({ publicKey: VALID_VAPID_PUBLIC_KEY });
      expect((await fetch(`${baseUrl}${VAPID_PUBLIC_KEY_PATH}`, { method: "POST", headers: { Origin: webOrigin } })).status).toBe(405);

      // Better Auth sign-in from allowed webOrigin succeeds and preserves Set-Cookie + CORS headers
      const otpSend = await request("/api/auth/email-otp/send-verification-otp",
        { email: "pwa@example.test", type: "sign-in" }, { headers: { Origin: webOrigin } });
      expect(otpSend.status).toBe(200);
      expect(otpSend.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      const signInRes = await request("/api/auth/sign-in/email-otp",
        { email: "pwa@example.test", otp: auth.sent.get("pwa@example.test") }, { headers: { Origin: webOrigin } });
      expect(signInRes.status).toBe(200);
      expect(signInRes.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      expect(signInRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      const cookie = sessionCookie(signInRes);

      // POST /v0/accounts from allowed webOrigin succeeds; disallowed origin returns 403
      const { keys } = createAccount();
      const client = createDevice("client");
      const genesis = genesisEntry(keys, joinRequest(client, keys.account), Date.now());
      expect((await request("/v0/accounts", genesis, { headers: { cookie, Origin: evilOrigin } })).status).toBe(403);
      const created = await request("/v0/accounts", genesis, { headers: { cookie, Origin: webOrigin } });
      expect(created.status).toBe(201);
      expect(created.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);

      // GET /v0/accounts exposes webPushPublicKey and /v0/account/login-methods allows webOrigin
      const acctRes = await request("/v0/accounts", undefined, { headers: { cookie, Origin: webOrigin } });
      expect(acctRes.status).toBe(200);
      expect(await acctRes.json()).toMatchObject({ accountId: keys.account, webPushPublicKey: VALID_VAPID_PUBLIC_KEY });
      const loginMethodsRes = await request("/v0/account/login-methods", undefined, { headers: { cookie, Origin: webOrigin } });
      expect(loginMethodsRes.status).toBe(200);
      expect(loginMethodsRes.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      expect((await request("/v0/account/login-methods", undefined, { headers: { cookie, Origin: evilOrigin } })).status).toBe(403);

      // WebSocket upgrade rejects disallowed browser Origin with 403
      const blockedWsUpgrade = await fetch(`${baseUrl}/ws`, {
        headers: { Origin: evilOrigin, Upgrade: "websocket", Connection: "Upgrade" },
      });
      expect(blockedWsUpgrade.status).toBe(403);

      // WebSocket upgrade from allowed webOrigin succeeds, advertises ONLY pushWeb + webPushPublicKey (no APNs/FCM!), and supports push_register_web
      const webWs = await openDeviceWs(wsUrl, keys.account, client, webOrigin);
      try {
        expect(webWs.welcome).toMatchObject({
          pushWeb: true,
          webPushPublicKey: VALID_VAPID_PUBLIC_KEY,
        });
        expect(webWs.welcome.push).toBeUndefined();
        expect(webWs.welcome.pushFcm).toBeUndefined();
        // APNs registration is rejected when only Web Push is configured
        webWs.send({ v: 0, t: "push_register", notification: "a1".repeat(32), activity: null, update: null });
        expect(await webWs.nextOf("error")).toMatchObject({ code: "unknown_type" });
        webWs.send({ v: 0, t: "push_register_web", subscription: VALID_SUBSCRIPTION });
        expect(await webWs.nextOf("push_registered")).toEqual({ v: 0, t: "push_registered" });

        // Native client (no Origin header) also connects cleanly and supersedes older socket on registration
        const nativeWs = await openDeviceWs(wsUrl, keys.account, client);
        try {
          nativeWs.send({ v: 0, t: "push_register_web", subscription: VALID_SUBSCRIPTION });
          expect(await nativeWs.nextOf("push_registered")).toEqual({ v: 0, t: "push_registered" });

          // Superseded older socket cannot register again
          webWs.send({ v: 0, t: "push_register_web", subscription: null });
          expect(await webWs.nextOf("error")).toMatchObject({ code: "stale_push_key" });

          // Account push_notify / recovery alert reaches registered web subscription
          const machine = createDevice("machine");
          // Register join announcement with webOrigin to trigger device_join wake to web subscriber
          const rv = b64u(crypto.getRandomValues(new Uint8Array(16)));
          // Open pair room via native WS then announce from allowed webOrigin
          const pairWs = new WebSocket(wsUrl);
          await new Promise<void>((res, rej) => { pairWs.onopen = () => res(); pairWs.onerror = () => rej(); });
          pairWs.send(JSON.stringify({ v: 0, t: "hello", mode: "pair" }));
          pairWs.send(JSON.stringify({ v: 0, t: "pair_open", rv, proto: 1 }));
          const opened = await new Promise<Record<string, unknown>>(resolve => {
            pairWs.onmessage = ({ data }) => resolve(JSON.parse(String(data)) as Record<string, unknown>);
          });
          expect(opened.t).toBe("pair_opened");
          const announceRes = await request("/v0/join-announcements", {
            v: 0, t: "join_announce", rv, device: machine.device, role: "machine", expiresAt: opened.expiresAt,
          }, { headers: { cookie, Origin: webOrigin } });
          expect(announceRes.status).toBe(204);
          expect(announceRes.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
          await Bun.sleep(30);
          expect(deliveries).toContainEqual({
            provider: "web",
            ...VALID_SUBSCRIPTION,
            kind: "device_join",
          });
          pairWs.close();
        } finally {
          nativeWs.close();
        }
      } finally {
        webWs.close();
      }
    } finally {
      await relay.stop();
    }
  });
});
