// A browser session of the web app, signed in to a relay in this process.
import { expect } from "bun:test";
import {
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  MemoryRecoverySyncStore,
  saveDeviceKeys,
  WebAccountClient,
  WebLiveSession,
} from "../../packages/client-core/src/index.ts";

export async function waitUntil(predicate: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function createSignedInWebSession(relayPort: number, email: string, sent: Map<string, string>,
  { send = fetch, openSocket }: {
    /** Sends one request, for example to a chosen replica. */
    send?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    openSocket?: (url: string) => WebSocket;
  } = {}) {
  const webOrigin = "http://localhost:5173";
  const wsUrl = `ws://127.0.0.1:${relayPort}/ws`;
  const cookies = new Map<string, string>();
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", webOrigin);
    if (cookies.size > 0 && !headers.has("Cookie")) {
      headers.set("Cookie", [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await send(input, { ...init, headers });
    const rawSet = res.headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
    for (const line of rawSet) {
      const pair = line.split(";", 1)[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  };

  const accountClient = new WebAccountClient({
    relayUrl: wsUrl,
    allowInsecureLoopback: true,
    fetchImpl,
    ...(openSocket && { openSocket }),
  });
  await accountClient.sendEmailOtp(email);
  const code = sent.get(email);
  if (!code) throw new Error(`Missing OTP for ${email}`);
  const lookup = await accountClient.verifyEmailOtp(email, code);
  expect(lookup.accountId).toBeNull();

  const keyStore = new MemoryDeviceKeyStore();
  const recoverySync = new MemoryRecoverySyncStore();
  const localStore = new MemoryLocalStore();
  const enrolled = await accountClient.completeFirstDeviceDirectly({
    recoverySync,
    loginIdentity: email.toLowerCase(),
    expectedAccountId: null,
    onDeviceReady: async device => {
      await saveDeviceKeys(keyStore, device);
    },
  });

  const session = new WebLiveSession({
    relayUrl: wsUrl,
    accountId: enrolled.accountId,
    keyStore,
    localStore,
    allowInsecureLoopback: true,
    requireExistingKeys: true,
    fetchImpl,
    initialDeviceEntries: enrolled.list.entries,
    ...(openSocket && { openSocket }),
  });
  await session.start();
  await session.waitForAuth(5_000);
  return { session, accountId: enrolled.accountId, wsUrl, keyStore, localStore };
}
