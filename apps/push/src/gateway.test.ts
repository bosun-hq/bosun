import { describe, expect, test } from "bun:test";
import type { ApnsNotification, ApnsTransport } from "./apns.ts";
import type { FcmMessage } from "./fcm.ts";
import { createPushGateway, MAX_REQUEST_BYTES } from "./gateway.ts";
import type { WebPushMessage } from "./webpush.ts";

const credential = Buffer.alloc(32, 1).toString("base64url");
const secondRelay = Buffer.alloc(32, 2).toString("base64url");
const rotatedCredential = Buffer.alloc(32, 3).toString("base64url");
const token = "a1".repeat(32);
const now = 1780000000000;
const wake = { token, kind: "wake" };
const endpoint = "http://localhost/v1/push";
const relays = [
  { id: "relay-a", credentials: [credential, rotatedCredential] },
  { id: "relay-b", credentials: [secondRelay] },
];
const activity = { token, kind: "activity", event: "update", sealed: Buffer.alloc(768).toString("base64url") };

function post(body: string, bearer = credential, contentType = "application/json") {
  return new Request(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": contentType },
    body,
  });
}

function setup() {
  const sent: ApnsNotification[] = [];
  let ticks = 0;
  const handle = createPushGateway({
    relays,
    now: () => now,
    monotonicNow: () => ticks,
    send: async (notification) => {
      sent.push(notification);
      return { status: 200 };
    },
  });
  return { handle, sent, advance: (ms: number) => { ticks += ms; } };
}

describe("push gateway", () => {
  test("separates FCM and APNs tokens and accepts only closed opaque FCM requests", async () => {
    const sent: FcmMessage[] = [];
    const handle = createPushGateway({
      relays,
      monotonicNow: () => 1,
      send: async () => ({ status: 200 }),
      sendFcm: async message => { sent.push(message); return "accepted"; },
    });
    const fcm = { ...wake, provider: "fcm" };
    for (let i = 0; i < 10; i++) expect((await handle(post(JSON.stringify(wake)))).status).toBe(204);
    expect((await handle(post(JSON.stringify(fcm)))).status).toBe(204);
    const sealed = Buffer.alloc(2688).toString("base64url");
    const snapshot = { provider: "fcm", token: "registration:Opaque_123", kind: "activity", sealed };
    expect((await handle(post(JSON.stringify(snapshot)))).status).toBe(204);
    for (const invalid of [
      { ...fcm, provider: "apns" }, { ...fcm, token: "has space" },
      { ...fcm, title: "title" }, { ...fcm, token: "a".repeat(2049) },
      { ...snapshot, event: "end" }, { ...snapshot, sealed: "wrong" }, { ...snapshot, title: "title" },
    ]) expect((await handle(post(JSON.stringify(invalid)))).status).toBe(400);
    expect(sent).toEqual([fcm, snapshot] as FcmMessage[]);
  });

  test("maps FCM token revocation and upstream throttling without exposing provider details", async () => {
    const handle = createPushGateway({
      relays, sendFcm: async ({ token }) => token === "revoked" ? "invalid_token" : { retryAfterSeconds: 60 },
    });
    const request = (token: string) => post(JSON.stringify({ provider: "fcm", token, kind: "wake" }));
    const revoked = await handle(request("revoked"));
    expect(revoked.status).toBe(410);
    expect(await revoked.json()).toEqual({ error: "invalid_token" });
    const throttled = await handle(request("throttled"));
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("60");
  });

  test("authenticates the single route before calling APNs", async () => {
    const { handle, sent } = setup();
    const unauthorized = await handle(post(JSON.stringify(wake), "unknown"));
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await unauthorized.json()).toEqual({ error: "unauthorized" });
    expect((await handle(new Request(endpoint, { method: "POST" }))).status).toBe(401);
    expect((await handle(new Request(endpoint))).status).toBe(405);
    expect((await handle(new Request(`${endpoint}/extra`))).status).toBe(404);
    expect((await handle(new Request(`${endpoint}?x=1`))).status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  test("rejects invalid and duplicate credentials at startup", () => {
    const send = async () => ({ status: 200 });
    for (const config of [
      [], {}, [{ id: "relay", credentials: [] }],
      [{ id: "relay", credentials: ["short"] }],
      [{ id: "relay", credentials: [credential, credential] }],
      [{ id: "relay", credentials: [`${credential.slice(0, -1)}B`] }],
      [relays[0]!, { id: "relay-a", credentials: [secondRelay] }],
      [relays[0]!, { id: "relay-c", credentials: [rotatedCredential] }],
    ]) {
      expect(() => createPushGateway({ relays: config, send })).toThrow("Invalid relay credentials file");
    }
  });

  test("sends only silent wake and fixed alert payloads", async () => {
    const { handle, sent } = setup();
    const banners = {
      approval: "A task needs your approval",
      task: "A task needs your attention",
      usage_limited: "A thread paused at its usage limit",
      usage_resumed: "Usage reset, paused work continued",
      usage_stopped: "Auto-continue stopped",
    };
    const wakeResult = await handle(post(JSON.stringify(wake), credential, "application/json; charset=utf-8"));
    expect(wakeResult.status).toBe(204);
    expect(await wakeResult.text()).toBe("");
    expect(sent.shift()).toEqual({
      token, topic: "dev.bosun.client", type: "background", priority: 5,
      body: JSON.stringify({ aps: { "content-available": 1 } }),
    });
    for (const [kind, body] of Object.entries(banners)) {
      expect((await handle(post(JSON.stringify({ token, kind })))).status).toBe(204);
      expect(sent.shift()).toEqual({
        token, topic: "dev.bosun.client", type: "alert", priority: 10,
        body: JSON.stringify({ aps: { alert: { title: "Bosun", body }, sound: "default" } }),
      });
    }
  });

  test("envelopes opaque ActivityKit state with local timestamps and fixed metadata", async () => {
    const { handle, sent } = setup();
    const { sealed } = activity;
    const timestamp = now / 1000;
    for (const [event, metadata] of [
      ["start", {
        "attributes-type": "BosunActivityAttributes", attributes: {},
        alert: { title: "Bosun", body: "Bosun activity started" },
        "stale-date": timestamp + 240,
      }],
      ["update", { "stale-date": timestamp + 240 }],
      ["end", { "dismissal-date": timestamp + 180 }],
    ] as const) {
      expect((await handle(post(JSON.stringify({ token, kind: "activity", event, sealed })))).status).toBe(204);
      const output = sent.shift()!;
      expect(output).toMatchObject({
        token, type: "liveactivity", topic: "dev.bosun.client.push-type.liveactivity",
        priority: event === "start" ? 10 : 5,
      });
      expect(JSON.parse(output.body)).toEqual({
        aps: { timestamp, event, "content-state": { sealed }, ...metadata },
      });
    }
  });

  test("rejects unexpected fields, invalid shapes, and noncanonical data", async () => {
    const { handle, sent } = setup();
    const invalid = [
      null, [], "wake", {}, { ...wake, token: "../device" }, { ...wake, token: "A0" },
      { ...wake, token: "a" }, { ...wake, token: "a".repeat(514) },
      { ...wake, kind: "other" }, { ...wake, kind: "toString" }, { ...wake, title: "private" },
      { ...wake, sealed: "W10" }, { ...wake, event: "end" },
      { ...activity, host: "invalid" }, { ...activity, timestamp: 1 },
      { ...activity, event: "cancel" }, { ...activity, sealed: {} },
      ...["", "W10", "A".repeat(3900), `${"A".repeat(1023)}=`, `${"A".repeat(1023)}+`,
        `${"A".repeat(1023)}\n`, ` ${"A".repeat(1023)}`].map((sealed) => ({ ...activity, sealed })),
    ];
    for (const source of [
      ...invalid.map((value) => JSON.stringify(value)),
      "{", `{"token":{},"token":"${token}","kind":"wake"}`,
      `{"token":"${token}","k\\u0069nd":"approval","kind":"wake"}`,
    ]) {
      const response = await handle(post(source));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request" });
    }
    expect((await handle(post(JSON.stringify(wake), credential, "text/plain"))).status).toBe(415);
    expect(sent).toHaveLength(0);
  });

  test("bounds both the streamed HTTP request and the serialized APNs payload", async () => {
    const { handle, sent } = setup();
    for (const bytes of [768, 1536, 2688]) {
      const sealed = Buffer.alloc(bytes, 251).toString("base64url");
      for (const event of ["start", "update", "end"]) {
        expect((await handle(post(JSON.stringify({ ...activity, event, sealed })))).status).toBe(204);
        const { body } = sent.at(-1)!;
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
        expect(JSON.parse(body).aps["content-state"]).toEqual({ sealed });
      }
    }
    expect(Buffer.byteLength(sent[6]!.body)).toBe(3804);
    const tooLarge = Buffer.alloc(3073).toString("base64url");
    expect((await handle(post(JSON.stringify({ ...activity, sealed: tooLarge })))).status).toBe(400);

    const oversize = new Request(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_REQUEST_BYTES));
          controller.enqueue(new Uint8Array([32]));
          controller.close();
        },
      }),
    });
    const result = await handle(oversize);
    expect(result.status).toBe(413);
    expect(await result.json()).toEqual({ error: "payload_too_large" });
    expect(sent).toHaveLength(9);
  });

  test("shares a relay allowance across rotated credentials and refills independently", async () => {
    const { handle, sent, advance } = setup();
    for (let i = 0; i < 60; i++) {
      const body = JSON.stringify({ ...wake, token: i.toString(16).padStart(2, "0") });
      expect((await handle(post(body, i % 2 ? credential : rotatedCredential))).status).toBe(204);
    }
    const newToken = JSON.stringify({ ...wake, token: "bc" });
    const limited = await handle(post(newToken, rotatedCredential));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("1");
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect((await handle(post(newToken, secondRelay))).status).toBe(204);
    advance(999);
    expect((await handle(post(newToken))).status).toBe(429);
    advance(1);
    expect((await handle(post(newToken))).status).toBe(204);
    expect(sent).toHaveLength(62);
  });

  test("credential reload preserves the token limit and existing credentials on invalid reload", async () => {
    const { handle } = setup();
    for (let i = 0; i < 10; i++) expect((await handle(post(JSON.stringify(wake)))).status).toBe(204);
    handle.reloadRelays([{ id: "relay-a", credentials: [rotatedCredential] }]);
    expect((await handle(post(JSON.stringify(wake)))).status).toBe(401);
    expect(() => handle.reloadRelays([])).toThrow();
    expect((await handle(post(JSON.stringify(wake), rotatedCredential))).status).toBe(429);
  });

  test("limits one token across relay IDs and kinds in a sliding one-minute window", async () => {
    const { handle, sent, advance } = setup();
    const sends = [
      ...["wake", "approval", "task", "usage_limited", "usage_resumed", "usage_stopped"].map((kind) => ({ token, kind })),
      activity, { ...activity, event: "start" }, { ...activity, event: "end" }, wake,
    ];
    expect((await handle(post(JSON.stringify(sends[0])))).status).toBe(204);
    advance(1000);
    await Promise.all(sends.slice(1).map(async (value, i) => {
      expect((await handle(post(JSON.stringify(value), i % 2 ? credential : secondRelay))).status).toBe(204);
    }));
    const limited = await handle(post(JSON.stringify(activity), secondRelay));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("59");
    expect((await handle(post(JSON.stringify({ ...wake, token: "bd" })))).status).toBe(204);
    advance(58_999);
    const almostReady = await handle(post(JSON.stringify(wake), rotatedCredential));
    expect(almostReady.status).toBe(429);
    expect(almostReady.headers.get("Retry-After")).toBe("1");
    advance(1);
    expect((await handle(post(JSON.stringify(wake)))).status).toBe(204);
    expect((await handle(post(JSON.stringify(wake), secondRelay))).status).toBe(429);
    advance(1000);
    expect((await handle(post(JSON.stringify(wake), secondRelay))).status).toBe(204);
    expect(sent).toHaveLength(13);
  });

  test("returns only fixed permanent and temporary failure categories", async () => {
    const failures: Array<[ApnsTransport, number, string]> = [
      [async () => ({ status: 410 }), 410, "invalid_token"],
      [async () => ({ status: 400, reason: "BadDeviceToken" }), 410, "invalid_token"],
      [async () => ({ status: 400, reason: "DeviceTokenNotForTopic" }), 410, "invalid_token"],
      [async () => ({ status: 403, reason: "InvalidProviderToken" }), 503, "delivery_unavailable"],
      [async () => ({ status: 429 }), 503, "delivery_unavailable"],
      [async () => ({ status: 500, reason: token }), 503, "delivery_unavailable"],
      [async () => { throw new Error(`request failed for ${token} using ${credential}`); }, 503, "delivery_unavailable"],
    ];
    for (const [send, status, error] of failures) {
      const handle = createPushGateway({ relays, send });
      const response = await handle(post(JSON.stringify(wake)));
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
    }
  });

  test("validates Web Push requests, emits fixed generic JSON payloads, and maps status codes", async () => {
    const webEndpoint = "https://web.push.apple.com/QBS-example-1";
    const p256dh = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const auth = "BTBZMqHH6r4Tts7J_aSIgg";
    const sentWeb: WebPushMessage[] = [];
    const handle = createPushGateway({
      relays,
      monotonicNow: () => 1,
      sendWeb: async msg => {
        sentWeb.push(msg);
        if (msg.endpoint.endsWith("/gone")) return "invalid_token";
        if (msg.endpoint.endsWith("/slow")) return { retryAfterSeconds: 30 };
        if (msg.endpoint.endsWith("/down")) return "unavailable";
        return "accepted";
      },
    });

    const approvalReq = { provider: "web", endpoint: webEndpoint, p256dh, auth, kind: "approval" };
    expect((await handle(post(JSON.stringify(approvalReq)))).status).toBe(204);
    expect(sentWeb[0]).toEqual({
      endpoint: webEndpoint,
      p256dh,
      auth,
      kind: "approval",
      payload: JSON.stringify({ v: 0, kind: "approval", title: "Bosun", body: "A task needs your approval" }),
    });

    const wakeReq = { provider: "web", endpoint: webEndpoint, p256dh, auth, kind: "wake" };
    expect((await handle(post(JSON.stringify(wakeReq)))).status).toBe(204);
    expect(JSON.parse(sentWeb[1]!.payload)).toEqual({
      v: 0, kind: "wake", title: "Bosun", body: "New activity in Bosun",
    });

    const recoveryReq = { provider: "web", endpoint: webEndpoint, p256dh, auth, kind: "account_recovery" };
    expect((await handle(post(JSON.stringify(recoveryReq)))).status).toBe(204);
    expect(JSON.parse(sentWeb[2]!.payload)).toEqual({
      v: 0, kind: "account_recovery", title: "Bosun", body: "A device was added to your account using a recovery key",
    });

    // Status code mapping
    const gone = await handle(post(JSON.stringify({ ...wakeReq, endpoint: `${webEndpoint}/gone` })));
    expect(gone.status).toBe(410);
    expect(await gone.json()).toEqual({ error: "invalid_token" });

    const slow = await handle(post(JSON.stringify({ ...wakeReq, endpoint: `${webEndpoint}/slow` })));
    expect(slow.status).toBe(429);
    expect(slow.headers.get("Retry-After")).toBe("30");
    expect(await slow.json()).toEqual({ error: "rate_limited" });

    const down = await handle(post(JSON.stringify({ ...wakeReq, endpoint: `${webEndpoint}/down` })));
    expect(down.status).toBe(503);
    expect(await down.json()).toEqual({ error: "delivery_unavailable" });

    // Rejects invalid shapes, extra fields, activity kind, non-HTTPS/private endpoints, and bad keys
    for (const invalid of [
      { ...wakeReq, title: "leak" },
      { ...wakeReq, token },
      { ...wakeReq, kind: "activity" },
      { ...wakeReq, endpoint: "http://web.push.apple.com/insecure" },
      { ...wakeReq, endpoint: "https://127.0.0.1/loopback" },
      { ...wakeReq, endpoint: "https://169.254.169.254/latest/meta-data" },
      { ...wakeReq, p256dh: "invalid" },
      { ...wakeReq, auth: "short" },
    ]) {
      expect((await handle(post(JSON.stringify(invalid)))).status).toBe(400);
    }
  });
});
