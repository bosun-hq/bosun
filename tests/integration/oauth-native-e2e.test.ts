import { createHash } from "node:crypto";
import { describe, expect, spyOn, test } from "bun:test";
import { startRelay } from "../../apps/api/src/server.ts";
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

const cookiePairs = (response: Response) => response.headers.getSetCookie().map(c => c.split(";", 1)[0]!);

/** Presses "确认登录" on the page `/complete` shows, as the browser that ran the flow would. */
async function confirmSignIn(realFetch: typeof fetch, origin: string, completeUrl: string, cookie: string, signal: AbortSignal) {
  const page = await realFetch(completeUrl, { headers: { Cookie: cookie }, signal });
  expect(page.status).toBe(200);
  const body = await page.text();
  expect(body).toContain("确认登录");
  expect(body).not.toContain("code=");
  return realFetch(`${origin}/v0/auth/oauth/complete`, {
    method: "POST", signal,
    headers: { Cookie: cookie, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ state: new URL(completeUrl).searchParams.get("state")!, decision: "allow" }).toString(),
  });
}

describe("Native OAuth (GitHub/Google), same-email linking and email-verified reset, with no server-held keys", () => {
  test("a first device enrolls without a recovery code; later sign-ins reach the same account but must be approved, recovered or reset", async () => {
    const sent = new Map<string, string>();
    const relay = startRelay({
      dbPath: ":memory:",
      hostname: "127.0.0.1",
      port: 0,
      accountAuth: {
        origin: "http://127.0.0.1:0",
        secret: "managed-sync-test-secret-with-32-chars-minimum",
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

      // 1. Provider discovery exposes GitHub, Google, Email and passkeys.
      const providers = await clientRelay.providers(AbortSignal.timeout(5_000));
      expect(providers).toEqual({ email: true, github: true, google: true, passkey: true });

      // 2. Device A signs up via email OTP and completes automatically, with no recovery code prompt.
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

      // 3. Device B (no iCloud sync, Device A offline) signs in by email: the relay holds no key, so it must be approved,
      //    recovered or reset; it is never handed the account.
      const storesB = memoryStores();
      const adapterB = desktopEnrollment({
        relay: clientRelay,
        stores: storesB,
        mount: async () => ({ source: fakeSource(), close: () => {} }),
      });
      await adapterB.sendSignInCode!(email, AbortSignal.timeout(5_000));
      const otp2 = sent.get(email)!;
      const joinedB = await adapterB.signIn(AbortSignal.timeout(5_000), { email, otp: otp2 });
      expect(joinedB.kind).toBe("existing");
      const escrow = await realFetch(`${origin}/v0/accounts/managed-key`);
      expect(await escrow.text()).not.toMatch(/"code"\s*:/);

      // 4. Device C signs in through the native Google OAuth bridge: the verified email links to the same account, which it must still join.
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

            const completeResp = await confirmSignIn(realFetch, origin, completeUrl, `${startCookies}; ${sessionCookies}`, signal);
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
            // The deep link alone cannot be redeemed: the exchange needs the poll secret only the starting client holds.
            const stolen = await realFetch(`${origin}/v0/auth/oauth/exchange`, {
              method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
              body: JSON.stringify({ code, state, pollSecret: Buffer.from(new Uint8Array(32).fill(7)).toString("base64url") }), signal,
            });
            expect(stolen.status).toBe(400);
            return { code, state };
          },
        });

        const oauthResult = await adapterC.signInWithOAuth!("google", AbortSignal.timeout(5_000));
        expect(oauthResult.kind).toBe("existing");
      } finally {
        fetchSpy.mockRestore();
      }

      // 4b. Device C2 signs in with GitHub when the bosun:// deep link never fires: the poll fallback completes the sign-in.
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
            const completeResp = await confirmSignIn(realFetch, origin, completeUrl, `${startCookies}; ${sessionCookies}`, signal);
            expect(completeResp.status).toBe(200);

            // Hang forever simulating broken bosun:// until aborted by the winning poll channel!
            return await new Promise<never>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        });

        const ghResult = await adapterC2.signInWithOAuth!("github", AbortSignal.timeout(5_000));
        expect(ghResult.kind).toBe("existing");
        expect(focused).toBe(true);
      } finally {
        ghSpy.mockRestore();
      }

      // 5. With every device gone, email reset recreates the account on this device; the old history is discarded, never read.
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

      // 6. Device E signs in to the reset account: it reaches the new account and, again, must be approved or recovered.
      const storesE = memoryStores();
      const adapterE = desktopEnrollment({
        relay: clientRelay,
        stores: storesE,
        mount: async () => ({ source: fakeSource(), close: () => {} }),
      });
      await adapterE.sendSignInCode!(email, AbortSignal.timeout(5_000));
      const otp4 = sent.get(email)!;
      const verifiedE = await adapterE.signIn(AbortSignal.timeout(5_000), { email, otp: otp4 });
      expect(verifiedE.kind).toBe("existing");
      expect(newAccountId).toBeTruthy();
    } finally {
      await actualServer.stop();
    }
  });

  test("only the browser that started and confirmed a sign-in releases its session, and an unverified provider email never links", async () => {
    const origin = "http://127.0.0.1:39185";
    const webOrigin = "http://127.0.0.1:39186";
    const email = "victim@example.test";
    let otp = "";
    const server = startRelay({
      dbPath: ":memory:", hostname: "127.0.0.1", port: 39185,
      accountAuth: {
        origin, secret: "managed-sync-test-secret-with-32-chars-minimum", registration: "open", rateLimit: false,
        sendEmail: async message => { otp = message.otp; },
        github: { clientId: "gh-id", clientSecret: "gh-secret" },
        webOrigins: [webOrigin],
      },
    });
    const realFetch = globalThis.fetch;
    let verified = false;
    const mock = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://github.com/login/oauth/access_token") return Promise.resolve(Response.json({ access_token: "gh-access", token_type: "bearer" }));
      if (url === "https://api.github.com/user") return Promise.resolve(Response.json({ id: 4242, login: "someone", email: null }));
      if (url === "https://api.github.com/user/emails") return Promise.resolve(Response.json([{ email, verified, primary: true }]));
      return realFetch(input, init);
    };
    const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mock, { preconnect: realFetch.preconnect }));
    try {
      await server.ready;
      const json = { "Content-Type": "application/json", Origin: origin };
      await realFetch(`${origin}/api/auth/email-otp/send-verification-otp`, { method: "POST", headers: json, body: JSON.stringify({ email, type: "sign-in" }) });
      const signedIn = await realFetch(`${origin}/api/auth/sign-in/email-otp`, { method: "POST", headers: json, body: JSON.stringify({ email, otp }) });
      const session = cookiePairs(signedIn).join("; ");
      expect(session).toContain("session_token=");

      const attempt = (fill: number) => {
        const secret = new Uint8Array(32).fill(fill);
        const state = createHash("sha256").update("bosun/oauth-state/v1").update(secret).digest("base64url");
        const poll = () => realFetch(`${origin}/v0/auth/oauth/poll`, { method: "POST", headers: json, body: JSON.stringify({ pollSecret: Buffer.from(secret).toString("base64url") }) });
        const start = (more = "", agent = "Macintosh") =>
          realFetch(`${origin}/v0/auth/oauth/start?provider=github&state=${state}${more}`, { headers: { "User-Agent": agent }, redirect: "manual" });
        const complete = (cookie: string, decision?: string, from = origin) => realFetch(`${origin}/v0/auth/oauth/complete${decision ? "" : `?state=${state}`}`, decision
          ? { method: "POST", headers: { Cookie: cookie, Origin: from, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, decision }).toString() }
          : { headers: { Cookie: cookie }, redirect: "manual" });
        return { poll, start, complete };
      };

      // A signed-in browser that never started the attempt releases nothing, by link or by form.
      const forwarded = attempt(1);
      await forwarded.complete(session);
      await forwarded.complete(session, "allow");
      expect((await forwarded.poll()).status).toBe(202);
      // Another attempt's proof does not carry over.
      const other = cookiePairs(await attempt(2).start()).join("; ");
      await forwarded.complete(`${session}; ${other}`, "allow");
      expect((await forwarded.poll()).status).toBe(202);

      // Started here: nothing is released before the confirmation, and a cross-site form is refused.
      const started = attempt(3);
      const proof = `${session}; ${cookiePairs(await started.start()).join("; ")}`;
      expect(await (await started.complete(proof)).text()).toContain(email);
      expect((await started.complete(proof, "allow", "https://evil.example")).status).toBe(403);
      expect((await started.poll()).status).toBe(202);
      await started.complete(proof, "allow");
      expect((await started.poll()).status).toBe(200);
      const declined = attempt(4);
      await declined.complete(`${session}; ${cookiePairs(await declined.start()).join("; ")}`, "cancel");
      expect((await declined.poll()).status).toBe(400);

      // An app that receives the browser's return skips the confirmation. Holding the poll secret is then not enough:
      // a forwarded start link sends the code to the device that opened it, and the sender's poll stays pending.
      for (const [fill, returns, target] of [[7, "app", "bosun://auth/callback"], [8, "45123", "http://127.0.0.1:45123/oauth/callback"]] as const) {
        const secret = Buffer.from(new Uint8Array(32).fill(fill)).toString("base64url");
        const direct = attempt(fill);
        const start = await direct.start(`&return=${returns}`);
        const done = await direct.complete(`${session}; ${cookiePairs(start).join("; ")}`);
        expect(done.status).toBe(303);
        const location = new URL(done.headers.get("Location")!);
        expect(location.href.startsWith(target + "?")).toBe(true);
        expect((await direct.poll()).status).toBe(202);
        const redeem = (code: string, pollSecret: string) => realFetch(`${origin}/v0/auth/oauth/exchange`, {
          method: "POST", headers: json, body: JSON.stringify({ code, state: location.searchParams.get("state"), pollSecret }),
        });
        const code = location.searchParams.get("code")!;
        expect((await redeem("A".repeat(43), secret)).status).toBe(400);
        expect((await redeem(code, Buffer.from(new Uint8Array(32).fill(99)).toString("base64url"))).status).toBe(400);
        expect((await redeem(code, secret)).status).toBe(200);
        expect((await redeem(code, secret)).status).toBe(400);
      }
      // Any phone app can listen on a port, and on Android claim the link, so those starts still ask.
      for (const [fill, returns, agent, status] of [
        [12, "app", "iPhone", 303], [13, "45123", "iPhone", 200], [14, "app", "Android", 200], [15, "45123", "Android", 200],
      ] as const) {
        const phone = attempt(fill);
        const start = await phone.start(`&return=${returns}`, agent);
        expect((await phone.complete(`${session}; ${cookiePairs(start).join("; ")}`)).status).toBe(status);
      }
      // The return is signed into the start cookie, so it cannot be changed on the way back.
      const tampered = attempt(9);
      const asked = cookiePairs(await tampered.start()).join("; ").replace("=ask.", "=app.");
      expect((await tampered.complete(`${session}; ${asked}`)).status).toBe(200);
      expect((await tampered.poll()).status).toBe(202);
      for (const returns of ["80", "70000", "https://evil.example", ""]) {
        expect((await attempt(10).start(`&return=${encodeURIComponent(returns)}`)).status).toBe(400);
      }
      // A refused authorization goes back to the app as well, and the poll reports it to a desktop client.
      const refused = attempt(11);
      const refusal = await refused.complete(cookiePairs(await refused.start("&return=app")).join("; "));
      expect(refusal.headers.get("Location")).toMatch(/^bosun:\/\/auth\/callback\?state=[\w-]+&error=oauth_failed$/);
      expect((await refused.poll()).status).toBe(400);

      // One browser, two sign-in pages: the newer one replaces the older one, and each says what became of it.
      const page = async (from: Response) => {
        const to = from.headers.get("Location")!;
        expect(to).toStartWith(origin);
        return to;
      };
      const older = attempt(12);
      const olderStart = await older.start();
      const newerStart = await attempt(13).start();
      const jar = [...new Map([...cookiePairs(olderStart), ...cookiePairs(newerStart)].map(pair => [pair.slice(0, pair.indexOf("=")), pair])).values()].join("; ");
      const approved = await page(await realFetch(`${origin}/api/auth/callback/github?${new URLSearchParams({
        state: new URL(olderStart.headers.get("Location")!).searchParams.get("state")!, code: "c",
      })}`, { headers: { Cookie: jar }, redirect: "manual" }));
      const stale = await (await realFetch(approved, { headers: { Cookie: jar }, redirect: "manual" })).text();
      expect(stale).toContain("这个登录页面已过期");
      expect(stale).toContain("如果 Bosun 已经登录，关掉这个页面就行");
      expect(stale).not.toContain("登录未完成");
      const olderPoll = await older.poll();
      expect(olderPoll.status).toBeGreaterThanOrEqual(400);
      expect(await olderPoll.json()).toMatchObject({ error: "expired" });
      // The provider's page was left open for so long that the server forgot the attempt, and its cookie is gone too.
      const forgotten = await page(await realFetch(`${origin}/api/auth/callback/github?state=forgotten&code=c`, { redirect: "manual" }));
      expect(await (await realFetch(forgotten)).text()).toContain("这个登录页面已过期");
      expect(await (await attempt(14).complete("")).text()).toContain("登录链接已过期");

      // GitHub reports the victim's address as unverified: no session for the existing user. Verified, it links.
      const github = async (fill: number) => {
        const start = await attempt(fill).start();
        const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
        const back = await realFetch(`${origin}/api/auth/callback/github?${new URLSearchParams({ state, code: "c" })}`, { headers: { Cookie: cookiePairs(start).join("; ") }, redirect: "manual" });
        return cookiePairs(back).some(c => /session_token=./.test(c));
      };
      expect(await github(5)).toBe(false);
      verified = true;
      expect(await github(6)).toBe(true);

      // The web client uses Better Auth's redirect: straight back to its own origin, signed in, with no page in between.
      const web = (callbackURL: string) => realFetch(`${origin}/api/auth/sign-in/social`, {
        method: "POST", headers: { ...json, Origin: webOrigin },
        body: JSON.stringify({ provider: "github", callbackURL, errorCallbackURL: `${callbackURL}?signin=failed`, disableRedirect: true }),
      });
      const begun = await web(`${webOrigin}/`);
      expect(begun.headers.get("Access-Control-Allow-Origin")).toBe(webOrigin);
      const { url } = await begun.json() as { url: string };
      const back = (query: Record<string, string>, cookie: string) => realFetch(
        `${origin}/api/auth/callback/github?${new URLSearchParams({ state: new URL(url).searchParams.get("state")!, ...query })}`,
        { headers: { Cookie: cookie }, redirect: "manual" });
      // Another browser that is handed the provider link has no state cookie, so it gets no session from it.
      const elsewhere = await back({ code: "c" }, "");
      expect(cookiePairs(elsewhere).some(c => /session_token=./.test(c))).toBe(false);
      expect(elsewhere.headers.get("Location")).toBe(`${webOrigin}/?signin=failed&error=state_mismatch`);
      const unknown = await realFetch(`${origin}/api/auth/callback/github?state=unknown&code=c`, { redirect: "manual" });
      expect(unknown.headers.get("Location")).toStartWith(`${origin}/v0/auth/oauth/failed`);
      const again = await web(`${webOrigin}/`);
      const { url: secondUrl } = await again.json() as { url: string };
      const home = await realFetch(
        `${origin}/api/auth/callback/github?${new URLSearchParams({ state: new URL(secondUrl).searchParams.get("state")!, code: "c" })}`,
        { headers: { Cookie: cookiePairs(again).join("; ") }, redirect: "manual" });
      expect(home.headers.get("Location")).toBe(`${webOrigin}/`);
      expect(cookiePairs(home).some(c => /session_token=./.test(c))).toBe(true);
    } finally {
      spy.mockRestore();
      await server.stop();
    }
  });
});
