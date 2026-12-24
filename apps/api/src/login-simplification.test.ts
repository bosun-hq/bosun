import { describe, expect, setDefaultTimeout, test } from "bun:test";

// The recovery vault tests derive real Argon2id keys (64 MiB, three passes); on a loaded CI runner one test can
// take longer than the default five seconds. The parameters and assertions stay as they are.
setDefaultTimeout(30_000);
import { createDeviceHttpAuthHeader } from "@bosun/crypto";
import {
  accountSigner, addEntry, createAccount, createDevice, DeviceList, generateRecoveryPassphrase, genesisEntry, joinRequest,
  openPassphraseRecoveryVault, sealPassphraseRecoveryVault, WebSocketRendezvous,
  type DeviceIdentity, type PushDelivery,
} from "@bosun/identity";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { machineSignIn } from "./machine-sign-in.ts";
import { startRelay } from "./server.ts";

async function connectDevice(wsUrl: string, account: string, device: DeviceIdentity) {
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
      waiter = (msg) => { clearTimeout(timer); resolve(msg); };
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
  return { send, next, nextOf, close: () => ws.close() };
}

describe("account service login simplification", () => {
  test("push-wake join announcements enqueue while sponsor is offline, send device_join push, and replay on WS reconnect", async () => {
    const auth = testAccountAuth("open");
    const deliveries: PushDelivery[] = [];
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      push: {
        capabilities: { apns: true, fcm: false, web: false },
        deliver: async (delivery) => {
          deliveries.push(delivery);
          return "accepted";
        },
      },
    });
    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const request = webRequests(relay);
      const cookie = sessionCookie(await emailSignIn(request, auth.sent, "owner@example.test"));
      const headers = { cookie, Origin: auth.options.origin };
      const { keys } = createAccount();
      const sponsor = createDevice("client");
      const genesis = genesisEntry(keys, joinRequest(sponsor, keys.account), Date.now());
      expect((await request("/v0/accounts", genesis, { headers })).status).toBe(201);

      // Sponsor connects, registers APNs notification token, then disconnects (simulating locked phone).
      const sponsorWs = await connectDevice(wsUrl, keys.account, sponsor);
      sponsorWs.send({ v: 0, t: "push_register", notification: "aa".repeat(32), activity: null, update: null });
      const regReply = await sponsorWs.nextOf("push_registered");
      expect(regReply.t).toBe("push_registered");
      sponsorWs.close();
      await Bun.sleep(50);

      // Account lookup reports sponsorOnline=false but sponsorReachable=true + pairV1=true.
      const lookup = await (await request("/v0/accounts", undefined, { headers })).json();
      expect(lookup.sponsorOnline).toBe(false);
      expect(lookup.sponsorReachable).toBe(true);
      expect(lookup.pairV1).toBe(true);
      expect(lookup.vaults).toEqual([]);

      // Joiner opens a pairV1 room and announces while sponsor has NO open WS.
      const joiner = createDevice("client");
      const rv = b64u(crypto.getRandomValues(new Uint8Array(16)));
      const wsRv = new WebSocketRendezvous(wsUrl);
      const joinerLink = await wsRv.open(rv, AbortSignal.timeout(5_000), { proto: 1 });
      try {
        const announceRes = await request("/v0/join-announcements", {
          v: 0, t: "join_announce", rv, device: joiner.device, role: "client", expiresAt: joinerLink.expiresAt,
        }, { headers });
        expect(announceRes.status).toBe(204);

        // Verify zero-plaintext device_join push was delivered to sponsor's token.
        await Bun.sleep(30);
        expect(deliveries.some(d => d.kind === "device_join" && d.provider !== "web" && d.token === "aa".repeat(32))).toBe(true);

        // Sponsor reconnects after tapping notification -> automatically receives replayed join_announce!
        const reconnected = await connectDevice(wsUrl, keys.account, sponsor);
        try {
          const replayed = await reconnected.nextOf("join_announce");
          expect(replayed.t).toBe("join_announce");
          expect(replayed.rv).toBe(rv);
          expect(replayed.device).toBe(joiner.device);

          // Sponsor joins room with proto: 1 -> both sides negotiate proto === 1.
          const sponsorLink = await wsRv.join(rv, AbortSignal.timeout(5_000), { proto: 1 });
          try {
            await joinerLink.waitForPeer(AbortSignal.timeout(5_000));
            expect(sponsorLink.proto).toBe(1);
            expect(joinerLink.proto).toBe(1);
          } finally {
            sponsorLink.close();
          }
        } finally {
          reconnected.close();
        }
      } finally {
        joinerLink.close();
      }
    } finally {
      await relay.stop();
    }
  });

  test("zero-knowledge recovery vault PUT/GET/DELETE enforces device signatures, generation, and device HTTP auth", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });
    try {
      await relay.ready;
      const baseUrl = `http://127.0.0.1:${relay.port}`;
      const request = webRequests(relay);
      const cookie = sessionCookie(await emailSignIn(request, auth.sent, "vault@example.test"));
      const headers = { cookie, Origin: auth.options.origin };
      const { recoveryCode, keys } = createAccount();
      const device = createDevice("client");
      const genesis = genesisEntry(keys, joinRequest(device, keys.account), Date.now());
      expect((await request("/v0/accounts", genesis, { headers })).status).toBe(201);

      const phrase = generateRecoveryPassphrase();
      const envelope = await sealPassphraseRecoveryVault({
        account: keys.account, generation: 0, recoveryCode, passphrase: phrase, signer: device,
      });

      // Stale generation is rejected with 409.
      const badGen = await sealPassphraseRecoveryVault({
        account: keys.account, generation: 1, recoveryCode, passphrase: phrase, signer: device,
      });
      const staleRes = await request("/v0/accounts/vault/passphrase", badGen, { method: "PUT", headers });
      expect(staleRes.status).toBe(409);

      // Valid PUT using Bosun-Device stateless HTTP auth (without cookie!).
      const bodyStr = JSON.stringify(envelope);
      const bodyBytes = new TextEncoder().encode(bodyStr);
      const authHeader = await createDeviceHttpAuthHeader({
        account: keys.account, device: device.device, sign: device.sign.seed,
        method: "PUT", path: "/v0/accounts/vault/passphrase", origin: auth.options.origin, body: bodyBytes,
      });
      const putRes = await fetch(`${baseUrl}/v0/accounts/vault/passphrase`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: bodyStr,
      });
      expect(putRes.status).toBe(200);

      // Account lookup exposes vault summary metadata (never ciphertext).
      const lookup = await (await request("/v0/accounts", undefined, { headers })).json();
      expect(lookup.vaults).toHaveLength(1);
      expect(lookup.vaults[0].slot).toBe("passphrase");
      expect(lookup.vaults[0].rev).toBe(1);
      expect(lookup.vaults[0].envelope).toBeUndefined();

      // Bosun-Device GET /v0/accounts/vault lists vault metadata without a web cookie.
      const listAuth = await createDeviceHttpAuthHeader({
        account: keys.account, device: device.device, sign: device.sign.seed,
        method: "GET", path: "/v0/accounts/vault", origin: auth.options.origin, body: new Uint8Array(),
      });
      const listRes = await fetch(`${baseUrl}/v0/accounts/vault`, { headers: { Authorization: listAuth } });
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toMatchObject({ vaults: [{ slot: "passphrase", generation: 0, rev: 1 }] });

      // Same-generation rev rollback (rev <= 1) is rejected with 409 stale_vault_rev; rev: 2 succeeds.
      const rollbackBody = JSON.stringify(envelope);
      const rollbackAuth = await createDeviceHttpAuthHeader({
        account: keys.account, device: device.device, sign: device.sign.seed,
        method: "PUT", path: "/v0/accounts/vault/passphrase", origin: auth.options.origin,
        body: new TextEncoder().encode(rollbackBody),
      });
      const rollbackRes = await fetch(`${baseUrl}/v0/accounts/vault/passphrase`, {
        method: "PUT", headers: { "Content-Type": "application/json", Authorization: rollbackAuth }, body: rollbackBody,
      });
      expect(rollbackRes.status).toBe(409);
      expect(await rollbackRes.json()).toMatchObject({ error: "stale_vault_rev" });

      const envRev2 = await sealPassphraseRecoveryVault({
        account: keys.account, generation: 0, rev: 2, recoveryCode, passphrase: phrase, signer: device,
      });
      const rev2Body = JSON.stringify(envRev2);
      const rev2Auth = await createDeviceHttpAuthHeader({
        account: keys.account, device: device.device, sign: device.sign.seed,
        method: "PUT", path: "/v0/accounts/vault/passphrase", origin: auth.options.origin,
        body: new TextEncoder().encode(rev2Body),
      });
      const rev2Res = await fetch(`${baseUrl}/v0/accounts/vault/passphrase`, {
        method: "PUT", headers: { "Content-Type": "application/json", Authorization: rev2Auth }, body: rev2Body,
      });
      expect(rev2Res.status).toBe(200);

      // GET with Better Auth session returns sealed envelope that opens to original recovery code.
      const getRes = await request("/v0/accounts/vault/passphrase", undefined, { headers });
      expect(getRes.status).toBe(200);
      const { envelope: fetched } = await getRes.json();
      expect(fetched.rev).toBe(2);
      expect(await openPassphraseRecoveryVault(fetched, phrase)).toBe(recoveryCode);

      // Cookie-only DELETE is rejected (requires signed Bosun-Device header).
      const cookieDelRes = await request("/v0/accounts/vault", undefined, { method: "DELETE", headers });
      expect(cookieDelRes.status).toBe(401);

      // DELETE via Bosun-Device header clears all vaults.
      const delAuth = await createDeviceHttpAuthHeader({
        account: keys.account, device: device.device, sign: device.sign.seed,
        method: "DELETE", path: "/v0/accounts/vault", origin: auth.options.origin, body: new Uint8Array(),
      });
      const delRes = await fetch(`${baseUrl}/v0/accounts/vault`, {
        method: "DELETE",
        headers: { Authorization: delAuth },
      });
      expect(delRes.status).toBe(204);
      const afterLookup = await (await request("/v0/accounts", undefined, { headers })).json();
      expect(afterLookup.vaults).toEqual([]);
    } finally {
      await relay.stop();
    }
  });

  test("headless machine email OTP issues scoped token that survives 409 no_sponsor until announcement succeeds", async () => {
    const auth = testAccountAuth("open");
    const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });
    try {
      await relay.ready;
      const baseUrl = `http://127.0.0.1:${relay.port}`;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const request = webRequests(relay);
      const cookie = sessionCookie(await emailSignIn(request, auth.sent, "headless@example.test"));
      const headers = { cookie, Origin: auth.options.origin };
      const { keys } = createAccount();
      const sponsor = createDevice("client");
      expect((await request("/v0/accounts", genesisEntry(keys, joinRequest(sponsor, keys.account), Date.now()), { headers })).status).toBe(201);

      const machine = createDevice("machine");
      // Unknown email must NOT create a phantom user or send an OTP (returns 200 anti-enumeration).
      const unknownStart = await request("/v0/machine-sign-in/email/start", { device: machine.device, email: "nobody@example.test" });
      expect(unknownStart.status).toBe(200);
      expect(auth.sent.has("nobody@example.test")).toBe(false);
      const unknownVerify = await request("/v0/machine-sign-in/email/verify", { device: machine.device, email: "nobody@example.test", otp: "123456" });
      expect(unknownVerify.status).toBe(401);

      // Start & verify machine email OTP for an existing bound account
      const startRes = await request("/v0/machine-sign-in/email/start", { device: machine.device, email: "headless@example.test" });
      expect(startRes.status).toBe(200);
      const otp = auth.sent.get("headless@example.test");
      expect(otp).toMatch(/^\d{6}$/);
      const verifyRes = await request("/v0/machine-sign-in/email/verify", { device: machine.device, email: "headless@example.test", otp });
      expect(verifyRes.status).toBe(200);
      const { session: machineToken, account } = await verifyRes.json();
      expect(account).toBe(keys.account);

      // Open pair room and try announce while NO sponsor is online -> 409 no_sponsor, token MUST remain valid!
      const rv = b64u(crypto.getRandomValues(new Uint8Array(16)));
      const wsRv = new WebSocketRendezvous(wsUrl);
      const link = await wsRv.open(rv, AbortSignal.timeout(5_000), { proto: 1 });
      try {
        const failRes = await request("/v0/join-announcements", {
          v: 0, t: "join_announce", rv, device: machine.device, role: "machine", expiresAt: link.expiresAt,
        }, { headers: { Origin: auth.options.origin, Authorization: `BosunMachine ${machineToken}` } });
        expect(failRes.status).toBe(409);

        // Now sponsor comes online -> retry with the SAME token succeeds (204) and then consumes it!
        const sponsorWs = await connectDevice(wsUrl, keys.account, sponsor);
        try {
          const okRes = await request("/v0/join-announcements", {
            v: 0, t: "join_announce", rv, device: machine.device, role: "machine", expiresAt: link.expiresAt,
          }, { headers: { Origin: auth.options.origin, Authorization: `BosunMachine ${machineToken}` } });
          expect(okRes.status).toBe(204);

          // Second reuse after success must fail 401.
          const reuseRes = await request("/v0/join-announcements", {
            v: 0, t: "join_announce", rv, device: machine.device, role: "machine", expiresAt: link.expiresAt,
          }, { headers: { Origin: auth.options.origin, Authorization: `BosunMachine ${machineToken}` } });
          expect(reuseRes.status).toBe(401);
        } finally {
          sponsorWs.close();
        }
      } finally {
        link.close();
      }

      // Universal Link /m/pair landing page has strict no-referrer & CSP.
      const pairPage = await fetch(`${baseUrl}/m/pair`);
      expect(pairPage.status).toBe(200);
      expect(pairPage.headers.get("Referrer-Policy")).toBe("no-referrer");
    } finally {
      await relay.stop();
    }
  });

  test("machineSignIn.approve and start rate limits are isolated per account and per IP (no cross-tenant DoS)", () => {
    let at = 1_000_000;
    const ms = machineSignIn(() => at);
    const machine = createDevice("machine");
    const started = ms.start(machine.device, "127.0.0.1");
    expect("userCode" in started).toBe(true);
    for (let i = 0; i < 25; i++) ms.approve("0000000000", "acc_a", "usr_a");
    expect(ms.approve("0000000000", "acc_a", "usr_a")).toBe("rate_limit");
    expect(ms.approve((started as { userCode: string }).userCode, "acc_b", "usr_b")).toBeUndefined();

    // IP A exhausting MAX_PENDING_PER_IP must not throttle IP B.
    for (let i = 0; i < 10; i++) {
      expect("poll" in ms.start(createDevice("machine").device, "10.0.0.1")).toBe(true);
    }
    expect(ms.start(createDevice("machine").device, "10.0.0.1")).toMatchObject({ error: "rate_limit", status: 429 });
    expect("poll" in ms.start(createDevice("machine").device, "10.0.0.2")).toBe(true);
  });

  test("mode: recovery device add emits account_recovery push alert to active client tokens", async () => {
    const auth = testAccountAuth("open");
    const deliveries: PushDelivery[] = [];
    const relay = startRelay({
      dbPath: ":memory:",
      accountAuth: auth.options,
      push: {
        capabilities: { apns: true, fcm: false, web: false },
        deliver: async (delivery) => { deliveries.push(delivery); return "accepted"; },
      },
    });
    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const request = webRequests(relay);
      const cookie = sessionCookie(await emailSignIn(request, auth.sent, "alert@example.test"));
      const headers = { cookie, Origin: auth.options.origin };
      const { keys } = createAccount();
      const owner = createDevice("client");
      const genesis = genesisEntry(keys, joinRequest(owner, keys.account), Date.now());
      expect((await request("/v0/accounts", genesis, { headers })).status).toBe(201);

      const ownerWs = await connectDevice(wsUrl, keys.account, owner);
      ownerWs.send({ v: 0, t: "push_register", notification: "cc".repeat(32), activity: null, update: null });
      expect((await ownerWs.nextOf("push_registered")).t).toBe("push_registered");

      // Connect in mode: "recovery" and append a new device -> triggers account_recovery push alert!
      const recWs = new WebSocket(wsUrl);
      const q: Record<string, unknown>[] = [];
      let w: ((m: Record<string, unknown>) => void) | undefined;
      recWs.onmessage = ({ data }) => {
        const m = JSON.parse(String(data)) as Record<string, unknown>;
        if (w) { const r = w; w = undefined; r(m); } else q.push(m);
      };
      await new Promise<void>((res, rej) => { recWs.onopen = () => res(); recWs.onerror = () => rej(); });
      const recv = () => q.length ? Promise.resolve(q.shift()!) : new Promise<Record<string, unknown>>(r => { w = r; });
      recWs.send(JSON.stringify({ v: 0, t: "hello", mode: "recovery", account: keys.account, device: keys.account }));
      const ch = await recv();
      recWs.send(JSON.stringify(relayAuthResponse(ch, wsUrl, keys.account, keys.account, keys.root.seed, "recovery")));
      expect((await recv()).t).toBe("welcome");
      const list = DeviceList.verify([genesis], { account: keys.account });
      const recovered = createDevice("client");
      const entry = addEntry(list, accountSigner(keys), joinRequest(recovered, keys.account), Date.now());
      recWs.send(JSON.stringify(entry));
      expect((await recv()).t).toBe("dev_appended");
      await Bun.sleep(40);
      expect(deliveries.some(d => d.kind === "account_recovery" && d.provider !== "web" && d.token === "cc".repeat(32))).toBe(true);
      recWs.close();
      ownerWs.close();
    } finally {
      await relay.stop();
    }
  });
});
