import { describe, expect, spyOn, test } from "bun:test";
import { startRelay } from "../../apps/account/src/server.ts";
import { desktopEnrollment } from "../../apps/client/src/enrollment/desktop.ts";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay.ts";
import type { DataSource } from "../../apps/client/src/data/source.ts";

function memoryStores() {
  const secrets = new Map<string, string>();
  const settings = new Map<string, unknown>();
  let boundAccount: string | null = null;
  return {
    secureStore: {
      async get(slot: string) { return secrets.get(slot) ?? null; },
      async set(slot: string, value: string) { secrets.set(slot, value); },
      async delete(slot: string) { secrets.delete(slot); },
    },
    localStore: {
      async getSetting(account: string | null, key: string) { return settings.get(`${account ?? "global"}:${key}`) ?? null; },
      async setSetting(account: string | null, key: string, value: unknown) {
        const k = `${account ?? "global"}:${key}`;
        if (value === null) settings.delete(k);
        else settings.set(k, value);
      },
      async bindAccount(account: string) {
        if (boundAccount !== null && boundAccount !== account) return false;
        boundAccount = account;
        return true;
      },
      async purgeAccount(account: string, _discardDrafts?: boolean, replacementAccount?: string) {
        if (boundAccount === account) boundAccount = replacementAccount ?? null;
      },
      async acceptFrame() { return "accept"; },
    },
  };
}

function fakeSource(): DataSource {
  return {
    connection: () => "connected",
    subscribe: () => () => {},
    threads: async () => [],
    machines: async () => [],
    projects: async () => [],
    messages: async () => [],
    send: async () => {},
  } as unknown as DataSource;
}

describe("Managed cloud sync, native OAuth (GitHub/Google), and email-verified reset", () => {
  test("first device auto-enrolls with managed key, second device auto-syncs with zero recovery codes, and Google/GitHub native OAuth merges same email", async () => {
    const sent = new Map<string, string>();
    const relay = startRelay({
      dbPath: ":memory:",
      hostname: "127.0.0.1",
      port: 0,
      accountAuth: {
        origin: "http://127.0.0.1:0",
        secret: "managed-sync-test-secret-with-32-chars-minimum",
        keyEncryptionKey: "dedicated-kek-secret-for-managed-sync-tests-32b",
        registration: "open",
        rateLimit: false,
        sendEmail: async ({ email, otp }) => { sent.set(email.toLowerCase(), otp); },
        github: { clientId: "gh-id", clientSecret: "gh-secret" },
        google: { clientId: "gg-id", clientSecret: "gg-secret" },
      },
    });
    // Start a real origin bound to the actual ephemeral port.
    await relay.stop();

    const actualServer = startRelay({
      dbPath: ":memory:",
      hostname: "127.0.0.1",
      port: 39184,
      accountAuth: {
        origin: "http://127.0.0.1:39184",
        secret: "managed-sync-test-secret-with-32-chars-minimum",
        keyEncryptionKey: "dedicated-kek-secret-for-managed-sync-tests-32b",
        registration: "open",
        rateLimit: false,
        sendEmail: async ({ email, otp }) => { sent.set(email.toLowerCase(), otp); },
        github: { clientId: "gh-id", clientSecret: "gh-secret" },
        google: { clientId: "gg-id", clientSecret: "gg-secret" },
      },
    });
    const origin = "http://127.0.0.1:39184";
    const wsUrl = "ws://127.0.0.1:39184/ws";
    const realFetch = globalThis.fetch;
    const email = "user@example.test";

    try {
      await actualServer.ready;
      const clientRelay = provisioningRelay(wsUrl);

      // 1. Provider discovery exposes GitHub, Google, Email, ManagedSync
      const providers = await clientRelay.providers(AbortSignal.timeout(5_000));
      expect(providers).toEqual({ email: true, github: true, google: true, passkey: true, managedSync: true });

      // 2. Device A signs up via email OTP — completes automatically with ZERO recovery code prompt, uploading managed key.
      const storesA = memoryStores();
      const adapterA = desktopEnrollment({
        relay: clientRelay,
        stores: storesA,
        mount: async () => ({ source: fakeSource(), close: () => {} }),
      });
      await adapterA.sendSignInCode!(email, AbortSignal.timeout(5_000));
      const otp1 = sent.get(email)!;
      expect(otp1).toMatch(/^\d{6}$/);
      const firstResult = await adapterA.signIn(AbortSignal.timeout(5_000), { email, otp: otp1 });
      expect(firstResult.kind).toBe("first");
      if (firstResult.kind !== "first" || !firstResult.completeAutomatically) throw new Error("expected completeAutomatically");
      const verifiedA = await firstResult.completeAutomatically(AbortSignal.timeout(5_000));
      expect(verifiedA.kind).toBe("verified");
      const accountId = verifiedA.accountLabel;
      verifiedA.close(); // Device A goes completely offline!

      // 3. Device B (brand new machine, NO iCloud sync, Device A offline!) signs in via email OTP -> auto-syncs directly into VerifiedEnrollment!
      const storesB = memoryStores();
      const adapterB = desktopEnrollment({
        relay: clientRelay,
        stores: storesB,
        mount: async () => ({ source: fakeSource(), close: () => {} }),
      });
      await adapterB.sendSignInCode!(email, AbortSignal.timeout(5_000));
      const otp2 = sent.get(email)!;
      const joinedB = await adapterB.signIn(AbortSignal.timeout(5_000), { email, otp: otp2 });
      expect(joinedB.kind).toBe("verified");
      if (joinedB.kind !== "verified") throw new Error("expected instant managed cloud sync");
      expect(joinedB.accountLabel).toBe(accountId);
      joinedB.close();

      // 4. Device C signs in via Google Native OAuth bridge -> auto-merges same verified email -> auto-syncs into the exact same Bosun account!
      const mockFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
          const payload = Buffer.from(JSON.stringify({
            sub: "google-sub-42", email, email_verified: true, name: "Test User",
          })).toString("base64url");
          return Promise.resolve(Response.json({
            access_token: "gg-access",
            token_type: "Bearer",
            id_token: `${header}.${payload}.sig`,
          }));
        }
        if (url.startsWith("https://www.googleapis.com/oauth2/") || url.startsWith("https://openidconnect.googleapis.com/")) {
          return Promise.resolve(Response.json({
            sub: "google-sub-42", id: "google-sub-42", email, email_verified: true, verified_email: true, name: "Test User",
          }));
        }
        return realFetch(input, init);
      };
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockFetch, { preconnect: realFetch.preconnect }));
      try {
        const storesC = memoryStores();
        const adapterC = desktopEnrollment({
          relay: clientRelay,
          stores: storesC,
          mount: async () => ({ source: fakeSource(), close: () => {} }),
          async openOAuth(startUrl, expectedState, signal) {
            // Simulate system browser hitting /v0/auth/oauth/start -> Google -> /api/auth/callback/google -> /v0/auth/oauth/complete
            const startResp = await realFetch(startUrl, { redirect: "manual", signal });
            expect(startResp.status).toBe(302);
            const authUrl = new URL(startResp.headers.get("Location")!);
            const providerState = authUrl.searchParams.get("state")!;
            const startCookies = startResp.headers.getSetCookie().map(c => c.split(";", 1)[0]).join("; ");

            const cbResp = await realFetch(`${origin}/api/auth/callback/google?${new URLSearchParams({ state: providerState, code: "mock-google-code" })}`, {
              headers: { Cookie: startCookies },
              redirect: "manual",
              signal,
            });
            expect(cbResp.status).toBe(302);
            const completeUrl = cbResp.headers.get("Location")!;
            expect(completeUrl).toContain("/v0/auth/oauth/complete");
            const sessionCookies = cbResp.headers.getSetCookie().map(c => c.split(";", 1)[0]).join("; ");

            const completeResp = await realFetch(completeUrl, { headers: { Cookie: sessionCookies }, signal });
            expect(completeResp.status).toBe(200);
            const htmlBody = await completeResp.text();
            const match = htmlBody.match(/bosun:\/\/auth\/callback\?[^"&]+(?:&amp;[^"&]+)*/);
            expect(match).not.toBeNull();
            const deepLink = new URL(match![0].replaceAll("&amp;", "&"));
            expect(deepLink.searchParams.get("error")).toBeNull();
            const code = deepLink.searchParams.get("code")!;
            const state = deepLink.searchParams.get("state")!;
            expect(code).toBeTruthy();
            expect(state).toBe(expectedState);
            return { code, state };
          },
        });

        const oauthResult = await adapterC.signInWithOAuth!("google", AbortSignal.timeout(5_000));
        expect(oauthResult.kind).toBe("verified");
        if (oauthResult.kind !== "verified") throw new Error("expected instant managed sync via Google OAuth");
        expect(oauthResult.accountLabel).toBe(accountId);
        oauthResult.close();
      } finally {
        fetchSpy.mockRestore();
      }

      // 4b. Device C2 signs in via GitHub OAuth when bosun:// deep link is completely unavailable (poll fallback, zero local TCP port!)
      const mockGithubFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === "https://github.com/login/oauth/access_token") {
          return Promise.resolve(Response.json({ access_token: "gh-access", token_type: "bearer" }));
        }
        if (url === "https://api.github.com/user") {
          return Promise.resolve(Response.json({ id: 777, login: "testuser", email }));
        }
        if (url === "https://api.github.com/user/emails") {
          return Promise.resolve(Response.json([{ email, verified: true, primary: true }]));
        }
        return realFetch(input, init);
      };
      const ghSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockGithubFetch, { preconnect: realFetch.preconnect }));
      try {
        let focused = false;
        const storesC2 = memoryStores();
        const adapterC2 = desktopEnrollment({
          relay: clientRelay,
          stores: storesC2,
          oauthPollIntervalMs: 50,
          onOAuthComplete: () => { focused = true; },
          mount: async () => ({ source: fakeSource(), close: () => {} }),
          async openOAuth(startUrl, _expectedState, signal) {
            // Browser finishes GitHub OAuth, but bosun:// never fires (e.g. dev mode / Linux / browser blocked custom scheme).
            const startResp = await realFetch(startUrl, { redirect: "manual", signal });
            expect(startResp.status).toBe(302);
            const authUrl = new URL(startResp.headers.get("Location")!);
            const providerState = authUrl.searchParams.get("state")!;
            const startCookies = startResp.headers.getSetCookie().map(c => c.split(";", 1)[0]).join("; ");

            const cbResp = await realFetch(`${origin}/api/auth/callback/github?${new URLSearchParams({ state: providerState, code: "mock-gh-code" })}`, {
              headers: { Cookie: startCookies },
              redirect: "manual",
              signal,
            });
            expect(cbResp.status).toBe(302);
            const completeUrl = cbResp.headers.get("Location")!;
            const sessionCookies = cbResp.headers.getSetCookie().map(c => c.split(";", 1)[0]).join("; ");
            const completeResp = await realFetch(completeUrl, { headers: { Cookie: sessionCookies }, signal });
            expect(completeResp.status).toBe(200);

            // Hang forever simulating broken bosun:// until aborted by the winning poll channel!
            return await new Promise<never>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        });

        const ghResult = await adapterC2.signInWithOAuth!("github", AbortSignal.timeout(5_000));
        expect(ghResult.kind).toBe("verified");
        if (ghResult.kind !== "verified") throw new Error("expected instant managed sync via GitHub OAuth poll fallback");
        expect(ghResult.accountLabel).toBe(accountId);
        expect(focused).toBe(true);
        ghResult.close();
      } finally {
        ghSpy.mockRestore();
      }

      // 5. Simulate legacy account without managed key (delete managed vault row) -> email reset recreates synced account seamlessly
      actualServer.store.db.query("DELETE FROM account_key_vaults WHERE account = ? AND slot = 'managed'").run(accountId);
      const storesD = memoryStores();
      const adapterD = desktopEnrollment({
        relay: clientRelay,
        stores: storesD,
        mount: async () => ({ source: fakeSource(), close: () => {} }),
      });
      await adapterD.sendSignInCode!(email, AbortSignal.timeout(5_000));
      const otp3 = sent.get(email)!;
      const legacy = await adapterD.signIn(AbortSignal.timeout(5_000), { email, otp: otp3 });
      expect(legacy.kind).toBe("existing");
      if (legacy.kind !== "existing" || !legacy.resetSync) throw new Error("expected existing account with resetSync");
      const resetVerified = await legacy.resetSync(AbortSignal.timeout(5_000));
      expect(resetVerified.kind).toBe("verified");
      expect(resetVerified.accountLabel).not.toBe(accountId);
      const newAccountId = resetVerified.accountLabel;
      resetVerified.close();

      // 6. Device E logs into the reset account -> auto-syncs into the newAccountId with 0 prompts!
      const storesE = memoryStores();
      const adapterE = desktopEnrollment({
        relay: clientRelay,
        stores: storesE,
        mount: async () => ({ source: fakeSource(), close: () => {} }),
      });
      await adapterE.sendSignInCode!(email, AbortSignal.timeout(5_000));
      const otp4 = sent.get(email)!;
      const verifiedE = await adapterE.signIn(AbortSignal.timeout(5_000), { email, otp: otp4 });
      expect(verifiedE.kind).toBe("verified");
      if (verifiedE.kind !== "verified") throw new Error("expected auto-sync after reset");
      expect(verifiedE.accountLabel).toBe(newAccountId);
      verifiedE.close();
    } finally {
      await actualServer.stop();
    }
  });
});
