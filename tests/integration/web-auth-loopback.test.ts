import { describe, expect, test } from "bun:test";
import {
  clearPersistedWebSession,
  ENCRYPTION_KEY_SLOT,
  loadDeviceKeys,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  MemoryRecoverySyncStore,
  prepareAccountLocalStore,
  recoverySyncSlotFor,
  restoreValidatedWebSession,
  saveDeviceKeys,
  savePersistedWebSession,
  SIGNING_KEY_SLOT,
  WebAccountClient,
  WebLiveSession,
  type FetchLike,
  type RecoverySyncKeyStore,
} from "../../packages/client-core/src/index.ts";
import {
  addEntry,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  joinRequest,
  openGrant,
} from "@bosun/identity";
import { ProtocolError, relayAuthResponse } from "@bosun/protocol";
import { testAccountAuth } from "../../apps/account/src/access-fixture.ts";
import { startRelay } from "../../apps/account/src/server.ts";

function allocateLoopbackPort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = probe.port!;
  void probe.stop(true);
  return port;
}

/** Minimal browser-like cookie jar for loopback fetch tests without leaking credentials to logs. */
function createCookieJarFetch(origin?: string): { fetchImpl: FetchLike; clear: () => void } {
  const cookies = new Map<string, string>();
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (origin) {
      headers.set("Origin", origin);
    }
    if (cookies.size > 0) {
      const pairs = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
      headers.set("Cookie", pairs);
    }
    const resp = await fetch(input, { ...init, headers });
    for (const setCookie of resp.headers.getSetCookie()) {
      const parts = setCookie.split(";").map(p => p.trim());
      const [first, ...attrs] = parts;
      if (!first) continue;
      const eqIdx = first.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = first.slice(0, eqIdx).trim();
      const value = first.slice(eqIdx + 1).trim();
      const lowerAttrs = attrs.map(a => a.toLowerCase());
      const expired = lowerAttrs.some(a => a === "max-age=0" || a.startsWith("max-age=-")) || value === "";
      if (expired) {
        cookies.delete(name);
      } else {
        cookies.set(name, value);
      }
    }
    return resp;
  };
  return {
    fetchImpl,
    clear: () => cookies.clear(),
  };
}

function openSocketWithOrigin(origin?: string): (url: string) => WebSocket {
  return (url: string) =>
    origin
      ? new WebSocket(url, { headers: { Origin: origin } } as unknown as string[])
      : new WebSocket(url);
}

describe("Web direct login, interrupted first-device resume, logout, and cross-origin loopback E2E", () => {
  test("fresh direct login -> reload restore -> explicit signout -> direct re-login preserves exact accountId without recovery UI", async () => {
    const port = allocateLoopbackPort();
    const origin = `http://127.0.0.1:${port}`;
    const auth = testAccountAuth("open");
    auth.options.origin = origin;

    const relay = startRelay({
      hostname: "127.0.0.1",
      port,
      dbPath: ":memory:",
      accountAuth: auth.options,
    });

    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const email = "direct-web-user@example.test";
      const jar = createCookieJarFetch(origin);
      const authStore = new MemoryLocalStore();
      const accountStores = new Map<string, MemoryLocalStore>();
      const resolveAccountStore = (accountId: string) => {
        let store = accountStores.get(accountId);
        if (!store) {
          store = new MemoryLocalStore();
          accountStores.set(accountId, store);
        }
        return store;
      };
      const keyStore = new MemoryDeviceKeyStore();
      const recoverySync = new MemoryRecoverySyncStore();

      const client = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: jar.fetchImpl,
      });

      // 1. Fresh account: email -> verify OTP -> completeFirstDeviceDirectly (zero recovery-code screen!).
      await client.sendEmailOtp(email);
      const otp1 = auth.sent.get(email);
      expect(typeof otp1).toBe("string");
      const lookup1 = await client.verifyEmailOtp(email, otp1!);
      expect(lookup1.accountId).toBeNull();

      const enrolled = await client.completeFirstDeviceDirectly({
        recoverySync,
        loginIdentity: email,
        expectedAccountId: lookup1.accountId,
        onDeviceReady: async device => {
          await keyStore.clear();
          await saveDeviceKeys(keyStore, device);
        },
      });
      const firstAccountId = enrolled.accountId;
      const firstDeviceId = enrolled.device.device;
      expect(firstAccountId.startsWith("acc_")).toBe(true);
      expect(firstDeviceId.startsWith("dev_")).toBe(true);
      // Staged journal is cleared after verified publication, while recovery sync slot persists.
      expect(await client.hasStagedFirstDevice(recoverySync, email, firstAccountId)).toBe(false);
      expect(await recoverySync.get(recoverySyncSlotFor(firstAccountId))).not.toBeNull();

      // Open real live WebSocket session and persist session metadata.
      const dataStore1 = resolveAccountStore(firstAccountId);
      await prepareAccountLocalStore(dataStore1, firstAccountId);
      const live1 = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: firstAccountId,
        keyStore,
        localStore: dataStore1,
        allowInsecureLoopback: true,
        requireExistingKeys: true,
        initialDeviceEntries: enrolled.list.entries,
      });
      try {
        await live1.start();
        await live1.waitForAuth(10_000);
        expect(live1.connection()).toBe("connected");
        await savePersistedWebSession(
          authStore,
          { accountId: firstAccountId, deviceId: firstDeviceId, relayUrl: wsUrl, email },
          true,
        );
      } finally {
        live1.close();
      }

      // 2. Reload / cold restore: validates persisted session + non-extractable keys + live relay auth.
      const restored = await restoreValidatedWebSession({
        authStore,
        resolveAccountStore,
        keyStore,
        allowInsecureLoopback: true,
        authTimeoutMs: 10_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) throw new Error("expected restore to succeed");
      expect(restored.record.accountId).toBe(firstAccountId);
      expect(restored.record.deviceId).toBe(firstDeviceId);
      expect(restored.session.connection()).toBe("connected");
      restored.session.close();

      // 3. Explicit sign-out: clears active session, active device keys, and cached store; reload is blocked.
      await clearPersistedWebSession(authStore, keyStore, dataStore1);
      await client.signOut();
      expect(await keyStore.get(SIGNING_KEY_SLOT)).toBeNull();
      expect(await keyStore.get(ENCRYPTION_KEY_SLOT)).toBeNull();
      const afterLogoutRestore = await restoreValidatedWebSession({
        authStore,
        resolveAccountStore,
        keyStore,
        allowInsecureLoopback: true,
      });
      expect(afterLogoutRestore.ok).toBe(false);
      if (afterLogoutRestore.ok) throw new Error("expected logout restore denial");
      expect(afterLogoutRestore.reason).toBe("missing");

      // 4. Direct re-login after sign-out: Email -> OTP -> automatic recovery sync -> EXACT SAME accountId,
      //    retires prior self-device cleanly so ZERO ghost active client devices remain!
      await client.sendEmailOtp(email);
      const otp2 = auth.sent.get(email);
      expect(typeof otp2).toBe("string");
      const lookup2 = await client.verifyEmailOtp(email, otp2!);
      expect(lookup2.accountId).toBe(firstAccountId);

      // Active device keys were removed on sign-out.
      await expect(loadDeviceKeys(keyStore, true)).rejects.toThrow();

      // Protected recovery-sync store enables automatic enrollment of a fresh device on the exact same account.
      const syncedRecovery = await recoverySync.get(recoverySyncSlotFor(firstAccountId));
      expect(syncedRecovery).not.toBeNull();
      const recovered = await client.recoverDeviceWithRecoveryCode({
        accountId: firstAccountId,
        recoveryCode: syncedRecovery!,
        recoverySync,
      });
      expect(recovered.accountId).toBe(firstAccountId);
      expect(recovered.device.device).not.toBe(firstDeviceId);
      // Ghost-device invariant: prior self-device is revoked, ONLY the new client device is active,
      // and account key rotated cleanly to k2 with publication open!
      expect(recovered.list.get(firstDeviceId)?.revokedSeq).toBeDefined();
      expect(recovered.list.active("client").map(d => d.device)).toEqual([recovered.device.device]);
      expect(recovered.list.activeAccountKey).toBe("k2");
      expect(recovered.list.accountKeyPublicationSuspended).toBe(false);

      await keyStore.clear();
      await saveDeviceKeys(keyStore, recovered.device);
      const dataStore2 = resolveAccountStore(firstAccountId);
      await prepareAccountLocalStore(dataStore2, firstAccountId);
      const live2 = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: firstAccountId,
        keyStore,
        localStore: dataStore2,
        allowInsecureLoopback: true,
        requireExistingKeys: true,
        initialDeviceEntries: recovered.list.entries,
      });
      try {
        await live2.start();
        await live2.waitForAuth(10_000);
        expect(live2.connection()).toBe("connected");
        // Settings device list reflects strictly ONE active device (the current browser) and one removed entry.
        const activeRoster2 = live2.devices().filter(d => d.revokedAt === undefined);
        const removedRoster2 = live2.devices().filter(d => d.revokedAt !== undefined);
        expect(activeRoster2.map(d => d.device)).toEqual([recovered.device.device]);
        expect(removedRoster2.map(d => d.device)).toEqual([firstDeviceId]);
      } finally {
        live2.close();
      }

      // 5. Repeat a SECOND sign-out + direct re-login (3rd total login) to prove repeated logins never accumulate ghosts!
      await clearPersistedWebSession(authStore, keyStore, dataStore2);
      await client.signOut();
      await client.sendEmailOtp(email);
      const lookup3 = await client.verifyEmailOtp(email, auth.sent.get(email)!);
      expect(lookup3.accountId).toBe(firstAccountId);
      const recovered3 = await client.recoverDeviceWithRecoveryCode({
        accountId: firstAccountId,
        recoveryCode: (await recoverySync.get(recoverySyncSlotFor(firstAccountId)))!,
        recoverySync,
      });
      expect(recovered3.accountId).toBe(firstAccountId);
      expect(recovered3.list.get(firstDeviceId)?.revokedSeq).toBeDefined();
      expect(recovered3.list.get(recovered.device.device)?.revokedSeq).toBeDefined();
      expect(recovered3.list.active("client").map(d => d.device)).toEqual([recovered3.device.device]);
      expect(recovered3.list.activeAccountKey).toBe("k3");
      expect(recovered3.list.accountKeyPublicationSuspended).toBe(false);
    } finally {
      await relay.stop();
    }
  });

  test("re-login revokes ONLY stale self-enrollments, preserves unrelated client devices and machines, and never drops sole access", async () => {
    const port = allocateLoopbackPort();
    const origin = `http://127.0.0.1:${port}`;
    const auth = testAccountAuth("open");
    auth.options.origin = origin;

    const relay = startRelay({
      hostname: "127.0.0.1",
      port,
      dbPath: ":memory:",
      accountAuth: auth.options,
    });

    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const email = "multi-device-safe@example.test";
      const jar = createCookieJarFetch(origin);
      const keyStore = new MemoryDeviceKeyStore();
      const recoverySync = new MemoryRecoverySyncStore();

      const client = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: jar.fetchImpl,
      });

      // 1. Browser A performs fresh direct signup -> devA1.
      await client.sendEmailOtp(email);
      const lookup1 = await client.verifyEmailOtp(email, auth.sent.get(email)!);
      expect(lookup1.accountId).toBeNull();
      const enrolledA1 = await client.completeFirstDeviceDirectly({
        recoverySync,
        loginIdentity: email,
        expectedAccountId: null,
        onDeviceReady: async device => {
          await keyStore.clear();
          await saveDeviceKeys(keyStore, device);
        },
      });
      const accountId = enrolledA1.accountId;
      const devA1 = enrolledA1.device;

      // 2. Enroll an UNRELATED second client (Mac B) and a daemon machine onto the same account.
      const unrelatedClient = createDevice("client");
      const machine = createDevice("machine");
      const ws = new WebSocket(wsUrl);
      const queue: Record<string, unknown>[] = [];
      let waiter: ((msg: Record<string, unknown>) => void) | null = null;
      ws.onmessage = ({ data }) => {
        const parsed = JSON.parse(String(data)) as Record<string, unknown>;
        if (waiter) {
          const resolve = waiter;
          waiter = null;
          resolve(parsed);
        } else {
          queue.push(parsed);
        }
      };
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error("ws open failed"));
      });
      const nextMsg = () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise<Record<string, unknown>>(resolve => {
              waiter = resolve;
            });
      const nextOf = async (type: string) => {
        for (;;) {
          const msg = await nextMsg();
          if (msg.t === type) return msg;
        }
      };
      ws.send(JSON.stringify({ v: 0, t: "hello", mode: "device", account: accountId, device: devA1.device }));
      const ch = await nextOf("challenge");
      ws.send(JSON.stringify(relayAuthResponse(ch, wsUrl, accountId, devA1.device, devA1.sign.seed, "device")));
      const wlc = await nextOf("welcome");
      expect(wlc.t).toBe("welcome");

      const currentList = enrolledA1.list.clone();
      const addOtherClient = addEntry(currentList, deviceSigner(devA1), joinRequest(unrelatedClient, accountId), Date.now());
      ws.send(JSON.stringify(addOtherClient));
      expect((await nextOf("dev_appended")).seq).toBe(addOtherClient.seq);
      currentList.append(addOtherClient);

      const addMachine = addEntry(currentList, deviceSigner(devA1), joinRequest(machine, accountId), Date.now());
      ws.send(JSON.stringify(addMachine));
      expect((await nextOf("dev_appended")).seq).toBe(addMachine.seq);
      currentList.append(addMachine);
      ws.close();

      // 3. Browser A signs out and re-logs in directly -> devA2.
      await keyStore.clear();
      const syncedCode = (await recoverySync.get(recoverySyncSlotFor(accountId)))!;
      const recoveredA2 = await client.recoverDeviceWithRecoveryCode({
        accountId,
        recoveryCode: syncedCode,
        recoverySync,
      });

      // ONLY Browser A's prior self-device (devA1) is revoked!
      expect(recoveredA2.list.get(devA1.device)?.revokedSeq).toBeDefined();
      // Unrelated client AND machine remain ACTIVE!
      expect(recoveredA2.list.isActive(unrelatedClient.device)).toBe(true);
      expect(recoveredA2.list.isActive(machine.device)).toBe(true);
      expect(recoveredA2.list.isActive(recoveredA2.device.device)).toBe(true);
      expect(recoveredA2.list.active("client").map(d => d.device).sort()).toEqual(
        [unrelatedClient.device, recoveredA2.device.device].sort(),
      );
      expect(recoveredA2.list.activeAccountKey).toBe("k2");
      expect(recoveredA2.list.accountKeyPublicationSuspended).toBe(false);

      // Verify the unrelated client can authenticate and decrypt its newly rotated k2 grant!
      const wsOther = new WebSocket(wsUrl);
      const qOther: Record<string, unknown>[] = [];
      let wOther: ((msg: Record<string, unknown>) => void) | null = null;
      wsOther.onmessage = ({ data }) => {
        const parsed = JSON.parse(String(data)) as Record<string, unknown>;
        if (wOther) {
          const resolve = wOther;
          wOther = null;
          resolve(parsed);
        } else {
          qOther.push(parsed);
        }
      };
      await new Promise<void>((res, rej) => {
        wsOther.onopen = () => res();
        wsOther.onerror = () => rej(new Error("wsOther open failed"));
      });
      const nextOther = () =>
        qOther.length > 0
          ? Promise.resolve(qOther.shift()!)
          : new Promise<Record<string, unknown>>(resolve => {
              wOther = resolve;
            });
      wsOther.send(JSON.stringify({ v: 0, t: "hello", mode: "device", account: accountId, device: unrelatedClient.device }));
      const chOther = await nextOther();
      wsOther.send(JSON.stringify(relayAuthResponse(chOther, wsUrl, accountId, unrelatedClient.device, unrelatedClient.sign.seed, "device")));
      expect((await nextOther()).t).toBe("welcome");
      wsOther.send(JSON.stringify({ v: 0, t: "grants", after: 0 }));
      const otherGrants: unknown[] = [];
      for (;;) {
        const m = await nextOther();
        if (m.t === "grant") otherGrants.push(m);
        else if (m.t === "grants_end") break;
      }
      wsOther.close();

      let unrelatedHasK2 = false;
      for (const g of otherGrants) {
        try {
          const opened = openGrant(g, { list: DeviceList.verify(recoveredA2.list.entries, { account: accountId }), reader: unrelatedClient });
          if (opened.scope === accountId && opened.key === "k2") unrelatedHasK2 = true;
          opened.secret.fill(0);
        } catch {
          // Ignore grants addressed to other recipients.
        }
      }
      expect(unrelatedHasK2).toBe(true);
    } finally {
      await relay.stop();
    }
  });

  test("interrupted first-device login fails closed on storage error before POST and resumes safely after disconnect", async () => {
    const port = allocateLoopbackPort();
    const origin = `http://127.0.0.1:${port}`;
    const auth = testAccountAuth("open");
    auth.options.origin = origin;

    const relay = startRelay({
      hostname: "127.0.0.1",
      port,
      dbPath: ":memory:",
      accountAuth: auth.options,
    });

    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const email = "interrupted-first@example.test";
      const jar = createCookieJarFetch(origin);
      const backingSync = new MemoryRecoverySyncStore();
      const keyStore = new MemoryDeviceKeyStore();

      // Part A: Storage write failure MUST abort BEFORE POST /v0/accounts (no stranded server account!).
      const failingSync: RecoverySyncKeyStore = {
        get: slot => backingSync.get(slot),
        set: async () => {
          throw new Error("simulated protected storage unavailable");
        },
        delete: slot => backingSync.delete(slot),
      };

      const clientA = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: jar.fetchImpl,
      });
      await clientA.sendEmailOtp(email);
      const lookupBefore = await clientA.verifyEmailOtp(email, auth.sent.get(email)!);
      expect(lookupBefore.accountId).toBeNull();

      let storageErr: unknown = null;
      try {
        await clientA.completeFirstDeviceDirectly({
          recoverySync: failingSync,
          loginIdentity: email,
          expectedAccountId: null,
        });
      } catch (err) {
        storageErr = err;
      }
      expect(storageErr).toBeInstanceOf(ProtocolError);
      expect((storageErr as ProtocolError).code).toBe("storage_error");
      // Server account was NEVER bound!
      expect((await clientA.lookupAccount()).accountId).toBeNull();

      // Part B: Disconnect AFTER POST /v0/accounts lands (before WS k1 / grants / key_active).
      const abortingClient = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: jar.fetchImpl,
        openSocket: () => {
          throw new Error("simulated network drop after POST /v0/accounts");
        },
      });
      await expect(
        abortingClient.completeFirstDeviceDirectly({
          recoverySync: backingSync,
          loginIdentity: email,
          expectedAccountId: null,
          onDeviceReady: async device => {
            await keyStore.clear();
            await saveDeviceKeys(keyStore, device);
          },
        }),
      ).rejects.toThrow("simulated network drop");

      // Server now has the bound accountId, AND local resumable stage + recovery sync are intact!
      const lookupAfterDrop = await clientA.lookupAccount();
      expect(lookupAfterDrop.accountId).not.toBeNull();
      const boundAccountId = lookupAfterDrop.accountId!;
      expect(await clientA.hasStagedFirstDevice(backingSync, email, boundAccountId)).toBe(true);
      expect(await backingSync.get(recoverySyncSlotFor(boundAccountId))).not.toBeNull();

      // Part C: Retry with healthy network resumes exact staged account, publishes k1 + grants + key_active,
      // verifies recipient grant readback, persists device keys, and clears staged journal cleanly.
      const resumed = await clientA.completeFirstDeviceDirectly({
        recoverySync: backingSync,
        loginIdentity: email,
        expectedAccountId: boundAccountId,
        onDeviceReady: async device => {
          await keyStore.clear();
          await saveDeviceKeys(keyStore, device);
        },
      });
      expect(resumed.accountId).toBe(boundAccountId);
      expect(resumed.list.activeAccountKey).toBe("k1");
      expect(await clientA.hasStagedFirstDevice(backingSync, email, boundAccountId)).toBe(false);

      // Verify resumed device authenticates live on the relay.
      const dataStore = new MemoryLocalStore();
      await prepareAccountLocalStore(dataStore, boundAccountId);
      const live = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: boundAccountId,
        keyStore,
        localStore: dataStore,
        allowInsecureLoopback: true,
        requireExistingKeys: true,
        initialDeviceEntries: resumed.list.entries,
      });
      try {
        await live.start();
        await live.waitForAuth(10_000);
        expect(live.connection()).toBe("connected");
      } finally {
        live.close();
      }
    } finally {
      await relay.stop();
    }
  });

  test("clearPersistedWebSession throws if active session or device keys cannot be removed", async () => {
    const authStore = new MemoryLocalStore();
    const realKeys = new MemoryDeviceKeyStore();
    const { keys } = createAccount();
    const dev = createDevice("client");
    await savePersistedWebSession(
      authStore,
      {
        accountId: keys.account,
        deviceId: dev.device,
        relayUrl: "wss://relay.bosun.sh/ws",
      },
      true,
    );
    await saveDeviceKeys(realKeys, dev);

    const stickyKeyStore = {
      get: (slot: typeof SIGNING_KEY_SLOT | typeof ENCRYPTION_KEY_SLOT) => realKeys.get(slot),
      set: (slot: typeof SIGNING_KEY_SLOT | typeof ENCRYPTION_KEY_SLOT, value: string) => realKeys.set(slot, value),
      delete: async () => {
        throw new Error("key delete failed");
      },
      clear: async () => {
        throw new Error("key clear failed");
      },
    };

    await expect(clearPersistedWebSession(authStore, stickyKeyStore)).rejects.toThrow("key clear failed");

    // Also verify failing authStore session pointer deletion throws instead of silently succeeding.
    const authStore2 = new MemoryLocalStore();
    await savePersistedWebSession(
      authStore2,
      {
        accountId: keys.account,
        deviceId: dev.device,
        relayUrl: "wss://relay.bosun.sh/ws",
      },
      true,
    );
    const stickyAuthStore: MemoryLocalStore = Object.assign(
      Object.create(Object.getPrototypeOf(authStore2)),
      authStore2,
      {
        setSetting: async () => {
          throw new Error("session pointer delete failed");
        },
        clearAll: async () => {},
      },
    );
    const freshKeys = new MemoryDeviceKeyStore();
    await saveDeviceKeys(freshKeys, dev);
    await expect(clearPersistedWebSession(stickyAuthStore, freshKeys)).rejects.toThrow("session pointer delete failed");
  });

  test("cross-origin loopback custom server and narrow HTTPS SameSite cookie policy", async () => {
    // 1. Cross-origin custom local loopback server (`http://127.0.0.1:5173` -> `http://127.0.0.1:<port>`)
    const port = allocateLoopbackPort();
    const relayOrigin = `http://127.0.0.1:${port}`;
    const webOrigin = "http://127.0.0.1:5173";
    const disallowedOrigin = "https://untrusted.example.test";
    const auth = testAccountAuth("open");
    auth.options.origin = relayOrigin;

    const relay = startRelay({
      hostname: "127.0.0.1",
      port,
      dbPath: ":memory:",
      accountAuth: auth.options,
      webOrigins: [webOrigin],
    });

    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const email = "cors-web@example.test";

      // Allowed preflight returns exact ACAO + ACAC + Vary: Origin; disallowed origin rejected 403.
      const preflight = await fetch(`${relayOrigin}/v0/accounts`, {
        method: "OPTIONS",
        headers: {
          Origin: webOrigin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Content-Type",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      expect(preflight.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(preflight.headers.get("Vary")).toBe("Origin");

      const badPreflight = await fetch(`${relayOrigin}/v0/accounts`, {
        method: "OPTIONS",
        headers: { Origin: disallowedOrigin, "Access-Control-Request-Method": "POST" },
      });
      expect(badPreflight.status).toBe(403);

      // Loopback HTTP MUST keep SameSite=Lax (never emit SameSite=None without HTTPS!).
      const sendRes = await fetch(`${relayOrigin}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: webOrigin },
        body: JSON.stringify({ email, type: "sign-in" }),
      });
      expect(sendRes.status).toBe(200);
      const otpSignInRes = await fetch(`${relayOrigin}/api/auth/sign-in/email-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: webOrigin },
        body: JSON.stringify({ email, otp: auth.sent.get(email) }),
      });
      expect(otpSignInRes.status).toBe(200);
      const httpCookies = otpSignInRes.headers.getSetCookie();
      expect(httpCookies.length).toBeGreaterThan(0);
      expect(httpCookies.some(c => /samesite=none/i.test(c))).toBe(false);

      // Full WebAccountClient direct enrollment + WS works from the allowlisted cross-origin browser.
      const jar = createCookieJarFetch(webOrigin);
      const keyStore = new MemoryDeviceKeyStore();
      const recoverySync = new MemoryRecoverySyncStore();
      const client = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: jar.fetchImpl,
        openSocket: openSocketWithOrigin(webOrigin),
      });
      await client.sendEmailOtp(email);
      const lookup = await client.verifyEmailOtp(email, auth.sent.get(email)!);
      expect(lookup.accountId).toBeNull();
      const enrolled = await client.completeFirstDeviceDirectly({
        recoverySync,
        loginIdentity: email,
        expectedAccountId: null,
        onDeviceReady: async device => {
          await keyStore.clear();
          await saveDeviceKeys(keyStore, device);
        },
      });
      expect(enrolled.accountId.startsWith("acc_")).toBe(true);
    } finally {
      await relay.stop();
    }

    // 2. Deployed HTTPS cross-origin sets SameSite=None; Secure; HttpOnly ONLY when distinct webOrigins configured;
    //    same-origin HTTPS keeps SameSite=Lax.
    const httpsCrossPort = allocateLoopbackPort();
    const httpsCrossAuth = testAccountAuth("open");
    httpsCrossAuth.options.origin = "https://relay.example.test";
    const httpsCrossRelay = startRelay({
      hostname: "127.0.0.1",
      port: httpsCrossPort,
      dbPath: ":memory:",
      accountAuth: httpsCrossAuth.options,
      webOrigins: ["https://app.example.test"],
    });
    try {
      await httpsCrossRelay.ready;
      const email = "https-cross@example.test";
      await fetch(`http://127.0.0.1:${httpsCrossPort}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://app.example.test" },
        body: JSON.stringify({ email, type: "sign-in" }),
      });
      const res = await fetch(`http://127.0.0.1:${httpsCrossPort}/api/auth/sign-in/email-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://app.example.test" },
        body: JSON.stringify({ email, otp: httpsCrossAuth.sent.get(email) }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.test");
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      const setCookies = res.headers.getSetCookie();
      expect(setCookies.some(c => /samesite=none/i.test(c) && /;\s*secure/i.test(c) && /;\s*httponly/i.test(c))).toBe(true);
    } finally {
      await httpsCrossRelay.stop();
    }

    const httpsSamePort = allocateLoopbackPort();
    const httpsSameAuth = testAccountAuth("open");
    httpsSameAuth.options.origin = "https://relay.example.test";
    const httpsSameRelay = startRelay({
      hostname: "127.0.0.1",
      port: httpsSamePort,
      dbPath: ":memory:",
      accountAuth: httpsSameAuth.options,
    });
    try {
      await httpsSameRelay.ready;
      const email = "https-same@example.test";
      await fetch(`http://127.0.0.1:${httpsSamePort}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://relay.example.test" },
        body: JSON.stringify({ email, type: "sign-in" }),
      });
      const res = await fetch(`http://127.0.0.1:${httpsSamePort}/api/auth/sign-in/email-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://relay.example.test" },
        body: JSON.stringify({ email, otp: httpsSameAuth.sent.get(email) }),
      });
      expect(res.status).toBe(200);
      const setCookies = res.headers.getSetCookie();
      expect(setCookies.some(c => /samesite=lax/i.test(c))).toBe(true);
      expect(setCookies.some(c => /samesite=none/i.test(c))).toBe(false);
    } finally {
      await httpsSameRelay.stop();
    }
  });

  test("current Web device reports online, POST /v0/join-announcements handles HTTP 204, and bilateral Web device approval works (decline + approve)", async () => {
    const port = allocateLoopbackPort();
    const origin = `http://127.0.0.1:${port}`;
    const auth = testAccountAuth("open");
    auth.options.origin = origin;

    const relay = startRelay({
      hostname: "127.0.0.1",
      port,
      dbPath: ":memory:",
      accountAuth: auth.options,
    });

    const waitUntil = async <T,>(fn: () => T | null | undefined, timeoutMs = 10_000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = fn();
        if (value) return value;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    };

    try {
      await relay.ready;
      const wsUrl = `ws://127.0.0.1:${relay.port}/ws`;
      const email = "bilateral-web-pair@example.test";

      // 1. Browser A signs up directly and stays connected as an online Web Sponsor.
      const jarA = createCookieJarFetch(origin);
      const keyStoreA = new MemoryDeviceKeyStore();
      const recoverySyncA = new MemoryRecoverySyncStore();
      const localStoreA = new MemoryLocalStore();
      const clientA = new WebAccountClient({
        relayUrl: wsUrl,
        allowInsecureLoopback: true,
        fetchImpl: jarA.fetchImpl,
      });

      await clientA.sendEmailOtp(email);
      const lookupA = await clientA.verifyEmailOtp(email, auth.sent.get(email)!);
      expect(lookupA.accountId).toBeNull();
      const enrolledA = await clientA.completeFirstDeviceDirectly({
        recoverySync: recoverySyncA,
        loginIdentity: email,
        expectedAccountId: null,
        onDeviceReady: async dev => {
          await keyStoreA.clear();
          await saveDeviceKeys(keyStoreA, dev);
        },
      });
      await prepareAccountLocalStore(localStoreA, enrolledA.accountId);
      const liveA = new WebLiveSession({
        relayUrl: wsUrl,
        accountId: enrolledA.accountId,
        keyStore: keyStoreA,
        localStore: localStoreA,
        allowInsecureLoopback: true,
        requireExistingKeys: true,
        initialDeviceEntries: enrolledA.list.entries,
      });

      try {
        await liveA.start();
        await liveA.waitForAuth(10_000);
        // Verify CURRENT connected Web device reports online === true (never undefined/offline!).
        const currentDevA = liveA.devices().find(d => d.current);
        expect(currentDevA).toBeDefined();
        expect(currentDevA?.device).toBe(enrolledA.device.device);
        expect(currentDevA?.online).toBe(true);

        // 2. Fresh Browser B (completely isolated empty local stores) verifies Email OTP on same account.
        const jarB = createCookieJarFetch(origin);
        const keyStoreB = new MemoryDeviceKeyStore();
        const recoverySyncB = new MemoryRecoverySyncStore();
        const localStoreB = new MemoryLocalStore();
        const clientB = new WebAccountClient({
          relayUrl: wsUrl,
          allowInsecureLoopback: true,
          fetchImpl: jarB.fetchImpl,
        });

        await clientB.sendEmailOtp(email);
        const lookupB = await clientB.verifyEmailOtp(email, auth.sent.get(email)!);
        expect(lookupB.accountId).toBe(enrolledA.accountId);
        expect(lookupB.sponsorOnline).toBe(true);

        // 3. Decline path: Browser B requests approval (HTTP 204 /v0/join-announcements!), Browser A declines.
        const declinedHandle = await clientB.startSecondaryPairing({
          accountId: enrolledA.accountId,
          deviceName: "Fresh Web B",
          platform: "web",
          recoverySync: recoverySyncB,
        });
        expect(declinedHandle.autoCompleting).toBe(true);
        expect(declinedHandle.sas).toMatch(/^\d{6}$/);

        const prompt1 = await waitUntil(() => liveA.pendingDeviceJoins()[0]);
        expect(prompt1.device).toBe(declinedHandle.device.device);
        expect(prompt1.name).toBe("Fresh Web B");
        expect(prompt1.sas).toBe(declinedHandle.sas);

        await liveA.respondDeviceJoin(prompt1.id, false);
        await expect(declinedHandle.waitForCompletion()).rejects.toThrow();
        expect(liveA.pendingDeviceJoins()).toHaveLength(0);
        expect(liveA.devices().filter(d => d.revokedAt === undefined)).toHaveLength(1);

        // 4. Approve path: Browser B retries, Browser A verifies matching 6-digit SAS and approves!
        const approvedHandle = await clientB.startSecondaryPairing({
          accountId: enrolledA.accountId,
          deviceName: "Fresh Web B",
          platform: "web",
          recoverySync: recoverySyncB,
        });
        expect(approvedHandle.autoCompleting).toBe(true);
        expect(approvedHandle.sas).toMatch(/^\d{6}$/);

        const prompt2 = await waitUntil(() => liveA.pendingDeviceJoins()[0]);
        expect(prompt2.device).toBe(approvedHandle.device.device);
        expect(prompt2.sas).toBe(approvedHandle.sas);

        await liveA.respondDeviceJoin(prompt2.id, true);
        const pairResult = await approvedHandle.waitForCompletion();
        expect(pairResult.account).toBe(enrolledA.accountId);
        expect(pairResult.list.isActive(approvedHandle.device.device)).toBe(true);

        // Browser B persists its approved keys and opens a live authenticated session!
        await saveDeviceKeys(keyStoreB, approvedHandle.device);
        await prepareAccountLocalStore(localStoreB, enrolledA.accountId);
        const liveB = new WebLiveSession({
          relayUrl: wsUrl,
          accountId: enrolledA.accountId,
          keyStore: keyStoreB,
          localStore: localStoreB,
          allowInsecureLoopback: true,
          requireExistingKeys: true,
          initialDeviceEntries: pairResult.list.entries,
        });
        try {
          await liveB.start();
          await liveB.waitForAuth(10_000);
          const rosterB = liveB.devices().filter(d => d.revokedAt === undefined);
          expect(rosterB.map(d => d.device).sort()).toEqual(
            [enrolledA.device.device, approvedHandle.device.device].sort(),
          );
          expect(rosterB.find(d => d.current)?.online).toBe(true);
          expect(rosterB.find(d => d.device === enrolledA.device.device)?.online).toBe(true);
        } finally {
          liveB.close();
        }
      } finally {
        liveA.close();
      }
    } finally {
      await relay.stop();
    }
  });
});
