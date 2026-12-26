import { expect, spyOn, test } from "bun:test";
import { createAccount, createDevice, genesisEntry, joinRequest } from "@bosun/identity";
import { b64u, fromB64u } from "@bosun/protocol";
import { sql } from "drizzle-orm";
import { loginMethodsClient } from "../../client/src/enrollment/native-login-methods.ts";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { serveRelay, startRelay } from "./server.ts";
import { Store } from "./store.ts";
import { isStagingAccountOrigin, stagingEmails, stagingOtp, stagingOtpHeader } from "./staging-otp.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

const text = new TextEncoder();
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const bytes = (...parts: (number | Uint8Array)[]) => Uint8Array.from(parts.flatMap(part =>
  typeof part === "number" ? [part] : [...part]));
const hash = async (value: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", value));

async function authenticator(origin: string) {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey));
  const credential = random(32);
  const id = b64u(credential);
  const rp = await hash(text.encode(new URL(origin).hostname));
  const cose = bytes(0xa5, 1, 2, 3, 0x26, 0x20, 1,
    0x21, 0x58, 32, point.slice(1, 33), 0x22, 0x58, 32, point.slice(33));
  const authData = bytes(rp, 0x45, 0, 0, 0, 0, new Uint8Array(16), 0, credential.length, credential, cose);
  const attestation = bytes(0xa3, 0x63, text.encode("fmt"), 0x64, text.encode("none"),
    0x68, text.encode("authData"), 0x58, authData.length, authData, 0x67, text.encode("attStmt"), 0xa0);
  const data = (type: string, challenge: string, claimedOrigin = origin) =>
    text.encode(JSON.stringify({ type, challenge, origin: claimedOrigin }));
  const fields = { id, rawId: id, type: "public-key" as const, clientExtensionResults: {} };
  let counter = 0;
  return {
    id,
    register(challenge: string, claimedOrigin?: string): RegistrationResponseJSON {
      return { ...fields, response: { clientDataJSON: b64u(data("webauthn.create", challenge, claimedOrigin)),
        attestationObject: b64u(attestation), authenticatorData: b64u(authData), publicKeyAlgorithm: -7, transports: ["internal"] } };
    },
    async authenticate(challenge: string): Promise<AuthenticationResponseJSON> {
      const count = new Uint8Array(4);
      new DataView(count.buffer).setUint32(0, ++counter);
      const authenticatorData = bytes(rp, 5, count);
      const clientDataJSON = data("webauthn.get", challenge);
      const signed = bytes(authenticatorData, await hash(clientDataJSON));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, signed));
      const integer = (value: Uint8Array) => {
        const start = value.findIndex(byte => byte !== 0);
        const magnitude = start === -1 ? new Uint8Array(1) : value.slice(start);
        const positive = magnitude[0]! & 0x80 ? bytes(0, magnitude) : magnitude;
        return bytes(2, positive.length, positive);
      };
      const elements = bytes(integer(raw.slice(0, 32)), integer(raw.slice(32)));
      return { ...fields, response: { authenticatorData: b64u(authenticatorData),
        clientDataJSON: b64u(clientDataJSON), signature: b64u(bytes(0x30, elements.length, elements)) } };
    },
  };
}

function enrolled(relay: Pick<ReturnType<typeof serveRelay>, "port">, origin: string) {
  const request = webRequests(relay);
  return {
    request,
    async bind(cookie: string) {
      const { keys } = createAccount();
      const genesis = genesisEntry(keys, joinRequest(createDevice("client"), keys.account), Date.now());
      const result = await request("/v0/accounts", genesis, { headers: { cookie, Origin: origin } });
      expect(result.status).toBe(201);
      return keys.account;
    },
    call(path: string, cookie?: string, body?: object) {
      return request("/v0/account/login-methods" + path, body, { headers: { Origin: origin, ...(cookie && { cookie }) } });
    },
    client(account: string) {
      return loginMethodsClient(origin.replace(/^http/, "ws") + "/ws", account, (target, init) =>
        request(new URL(target).pathname, undefined, init));
    },
  };
}

test("native account management verifies WebAuthn and replacement email with staging OTP", async () => {
  // The same fixture can exercise the built account service on an isolated loopback staging deployment.
  const configuredPort = Bun.env.BOSUN_TEST_LOGIN_STAGING_PORT;
  const port = Number(configuredPort);
  const origin = Bun.env.BOSUN_TEST_LOGIN_STAGING_ORIGIN ?? "https://login-staging.example.test";
  if (!isStagingAccountOrigin(origin) || (configuredPort !== undefined && (!Number.isInteger(port) || port <= 1024 || port > 65_535))) {
    throw new Error("Login acceptance requires an isolated staging origin and loopback TCP port");
  }
  const relay = configuredPort === undefined ? await startRelay({ dbPath: ":memory:", hostname: "127.0.0.1",
    accountAuth: { origin, secret: b64u(random(32)), registration: "open", stagingFixedOtp: true, rateLimit: false } }) : undefined;
  const { request, bind, call, client } = enrolled(relay ?? { port }, origin);
  const signal = new AbortController().signal;
  const [before, after] = stagingEmails as readonly [string, string, string];
  try {
    const health = await request("/health");
    expect(health.headers.get(stagingOtpHeader)).toBe("1");
    expect((await call("")).status).toBe(401);
    expect((await request("/v0/account/login-methods")).status).toBe(403);
    const signIn = (email: string) => request("/api/auth/sign-in/email-otp", { email, otp: stagingOtp }, { headers: { Origin: origin } });
    expect((await request("/api/auth/email-otp/send-verification-otp", { email: before, type: "sign-in" })).status).toBe(200);
    const account = await bind(sessionCookie(await signIn(before)));
    const api = client(account);
    await expect(api.list(signal)).rejects.toMatchObject({ code: "reauth_required" });
    await api.beginEmailReauth(before, signal);
    await expect(api.beginEmailReauth(before, signal)).rejects.toMatchObject({ code: "rate_limit", retryAfterSeconds: 60 });
    expect((await api.finishEmailReauth(before, stagingOtp, signal)).email).toMatchObject({ address: before, canSignIn: true });
    const key = await authenticator(origin);
    const invalid = await api.beginPasskeyRegistration(signal);
    await expect(invalid.finish(key.register(invalid.options.challenge, "https://different-staging.example.test"), signal))
      .rejects.toMatchObject({ code: "invalid_passkey" });
    const add = await api.beginPasskeyRegistration(signal);
    expect(fromB64u(add.options.challenge).length).toBeGreaterThan(15);
    expect(add.options.authenticatorSelection?.residentKey).toBe("required");
    const registered = await add.finish(key.register(add.options.challenge), signal, "Fixture passkey");
    expect(registered.passkeys).toEqual([{ id: expect.any(String), name: "Fixture passkey", createdAt: expect.any(Number) }]);
    expect(JSON.stringify(registered)).not.toContain("credentialID");
    await expect(add.finish(key.register(add.options.challenge), signal)).rejects.toMatchObject({ code: "invalid_passkey" });
    api.clearSession();
    const wrong = await client(createAccount().keys.account).beginPasskeyReauth(signal, before);
    expect(wrong.options.allowCredentials ?? []).toEqual([]);
    await expect(wrong.finish(await key.authenticate(wrong.options.challenge), signal))
      .rejects.toMatchObject({ code: "invalid_passkey" });
    if (relay?.store instanceof Store) {
      const otherEmail = stagingEmails[2]!;
      expect((await request("/api/auth/email-otp/send-verification-otp", { email: otherEmail, type: "sign-in" })).status).toBe(200);
      const other = await signIn(otherEmail);
      const otherAccount = await bind(sessionCookie(other));
      const { user } = await other.json() as { user: { id: string } };
      // Legacy databases can contain duplicate IDs. The plugin finds the first owner's
      // row globally. A matching row on the requested account is not enough to return it.
      relay.store.db.run(`INSERT INTO "passkey"
        (id, "userId", "credentialID", "publicKey", counter, "deviceType", "backedUp")
        SELECT 'duplicate-fixture', ?, "credentialID", "publicKey", counter, "deviceType", "backedUp"
        FROM "passkey" WHERE id = ?`, [user.id, registered.passkeys[0]!.id]);
      const duplicate = await client(otherAccount).beginPasskeyReauth(signal, otherEmail);
      await expect(duplicate.finish(await key.authenticate(duplicate.options.challenge), signal))
        .rejects.toMatchObject({ code: "invalid_passkey" });
      relay.store.db.run('DELETE FROM "passkey" WHERE id = ?', ["duplicate-fixture"]);
    }
    const reauth = await api.beginPasskeyReauth(signal, before);
    expect(reauth.options.allowCredentials).toEqual([{ id: key.id, type: "public-key" }]);
    expect((await reauth.finish(await key.authenticate(reauth.options.challenge), signal)).account).toBe(account);
    await api.beginEmailChange(after, signal);
    expect((await api.list(signal)).email.address).toBe(before);
    await expect(api.finishEmailChange(after, "000000", signal)).rejects.toMatchObject({ code: "invalid_code" });
    const replaced = await api.finishEmailChange(after, stagingOtp, signal);
    expect(replaced.email).toMatchObject({ address: after, verified: true });
    await expect(api.finishEmailChange(after, stagingOtp, signal)).rejects.toMatchObject({ code: "invalid" });
    expect((await api.deletePasskey(registered.passkeys[0]!.id, signal)).passkeys).toEqual([]);
    expect((await request("/api/auth/email-otp/change-email", { newEmail: before, otp: stagingOtp })).status).toBe(404);
    const noAccount = await call("/reauth/email/finish", undefined, { account, email: before, otp: stagingOtp });
    expect(noAccount.status).toBe(400);
    expect(await noAccount.json()).toEqual({ error: "invalid_code" });
  } finally { await relay?.stop(); }
});

async function assertLastMethod(store: Store | Awaited<ReturnType<typeof testPostgresStore>>) {
  const auth = testAccountAuth();
  const origin = auth.options.origin;
  const relay = serveRelay({ dbPath: ":memory:", hostname: "127.0.0.1",
    accountAuth: { ...auth.options, github: { clientId: "fixture", clientSecret: "fixture" } } }, store);
  const { request, bind, call } = enrolled(relay, origin);
  const email = "owner@example.test";
  const alter = async (value: ReturnType<typeof sql>, statement: string, items: string[]) => {
    if (store instanceof Store) store.db.run(statement, items);
    else await store.db.execute(value);
  };
  try {
    await relay.ready;
    const signed = await emailSignIn(request, auth.sent, email);
    const cookie = sessionCookie(signed);
    const { user } = await signed.json() as { user: { id: string } };
    await bind(cookie);
    const id = user.id;
    const old = new Date(Date.now() - 600_000).toISOString();
    await alter(sql`UPDATE "session" SET "createdAt" = ${old} WHERE "userId" = ${id}`,
      'UPDATE "session" SET "createdAt" = ? WHERE "userId" = ?', [old, id]);
    expect(await (await call("/github/unlink", cookie, { id: "fixture-link" })).json()).toEqual({ error: "reauth_required" });
    const fresh = sessionCookie(await emailSignIn(request, auth.sent, email));
    const stamp = new Date().toISOString();
    await alter(sql`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
        VALUES ('fixture-link', 'provider-id', 'github', ${id}, ${stamp}, ${stamp})`,
      `INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
        VALUES ('fixture-link', 'provider-id', 'github', ?, ?, ?)`, [id, stamp, stamp]);
    await alter(sql`INSERT INTO "passkey" (id, "credentialID", "publicKey", "userId", counter, "deviceType", "backedUp", "createdAt")
        VALUES ('fixture-key', 'credential-id', 'fixture-public-key', ${id}, 0, 'singleDevice', false, ${stamp})`,
      `INSERT INTO "passkey" (id, "credentialID", "publicKey", "userId", counter, "deviceType", "backedUp", "createdAt")
        VALUES ('fixture-key', 'credential-id', 'fixture-public-key', ?, 0, 'singleDevice', 0, ?)`, [id, stamp]);
    await alter(sql`UPDATE "user" SET "emailVerified" = false WHERE id = ${id}`,
      'UPDATE "user" SET "emailVerified" = 0 WHERE id = ?', [id]);
    const info = await (await call("", fresh)).json();
    expect(info).toMatchObject({
      email: { canSignIn: false }, github: [{ id: "fixture-link" }], passkeys: [{ id: "fixture-key" }],
    });
    for (const [path, key] of [["/api/auth/passkey/delete-passkey", "id"], ["/api/auth/unlink-account", "accountId"]]) {
      expect((await request(path!, { [key!]: "fixture-key" }, { headers: { Cookie: fresh, Origin: origin } })).status).toBe(404);
    }
    const concurrent = await Promise.all([
      call("/github/unlink", fresh, { id: "fixture-link" }),
      call("/passkeys/delete", fresh, { id: "fixture-key" }),
    ]);
    expect(concurrent.map(result => result.status).sort()).toEqual([200, 409]);
    expect(await concurrent.find(result => result.status === 409)!.json()).toEqual({ error: "last_method" });
  } finally { await relay.stop(); }
}

test("mixed staging uses delivered codes for native reauthentication and changing a beta email", async () => {
  const auth = testAccountAuth("open");
  const relay = await startRelay({ dbPath: ":memory:", hostname: "127.0.0.1",
    accountAuth: { ...auth.options, stagingFixedOtp: true } });
  const { request, bind, client } = enrolled(relay, auth.options.origin);
  const before = "beta@example.test";
  const after = "replacement@example.test";
  const fixture = stagingEmails[0]!;
  const signal = new AbortController().signal;
  const issued = (email: string) => {
    const code = auth.sent.get(email);
    expect(typeof code === "string" && /^\d{6}$/.test(code) && code !== stagingOtp).toBeTrue();
    return code!;
  };
  try {
    await relay.ready;
    const account = await bind(sessionCookie(await emailSignIn(request, auth.sent, before)));
    const api = client(account);
    await api.beginEmailReauth(before, signal);
    await expect(api.finishEmailReauth(before, stagingOtp, signal)).rejects.toMatchObject({ code: "invalid_code" });
    expect((await api.finishEmailReauth(before, issued(before), signal)).email.canSignIn).toBeTrue();
    await expect(api.beginEmailChange(fixture, signal)).rejects.toMatchObject({ code: "forbidden" });
    await expect(api.finishEmailChange(fixture, stagingOtp, signal)).rejects.toMatchObject({ code: "forbidden" });
    await api.beginEmailChange(after, signal);
    expect((await api.list(signal)).email.address).toBe(before);
    await expect(api.finishEmailChange(after, stagingOtp, signal)).rejects.toMatchObject({ code: "invalid_code" });
    expect((await api.finishEmailChange(after, issued(after), signal)).email).toMatchObject({ address: after, canSignIn: true });

    expect((await request("/api/auth/email-otp/send-verification-otp", { email: fixture, type: "sign-in" })).ok).toBeTrue();
    const signedFixture = await request("/api/auth/sign-in/email-otp", { email: fixture, otp: stagingOtp });
    const fixtureApi = client(await bind(sessionCookie(signedFixture)));
    await fixtureApi.beginEmailReauth(fixture, signal);
    await fixtureApi.finishEmailReauth(fixture, stagingOtp, signal);
    const privateAddress = "private@example.test";
    await expect(fixtureApi.beginEmailChange(privateAddress, signal)).rejects.toMatchObject({ code: "forbidden" });
    await expect(fixtureApi.finishEmailChange(privateAddress, stagingOtp, signal)).rejects.toMatchObject({ code: "forbidden" });
    expect(auth.sent.has(privateAddress)).toBeFalse();
  } finally { await relay.stop(); }
});

test("only one of two concurrent removals succeeds with no usable email (SQLite)", () => assertLastMethod(new Store(":memory:")));

test("GitHub sign-in does not re-establish a removed link by matching the verified email", async () => {
  const auth = testAccountAuth();
  const origin = auth.options.origin;
  const store = new Store(":memory:");
  const relay = serveRelay({ dbPath: ":memory:", hostname: "127.0.0.1",
    accountAuth: { ...auth.options, github: { clientId: "fixture", clientSecret: "fixture" } } }, store);
  const { request, bind, call } = enrolled(relay, origin);
  const email = "linked@example.test";
  const realFetch = globalThis.fetch;
  const mockFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      return Promise.resolve(Response.json({ access_token: "fixture", token_type: "bearer" }));
    }
    if (url === "https://api.github.com/user") return Promise.resolve(Response.json({ id: 1, login: "fixture", email }));
    if (url === "https://api.github.com/user/emails") return Promise.resolve(Response.json([{ email, verified: true, primary: true }]));
    return realFetch(input, init);
  };
  const fetchFixture = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockFetch, { preconnect: realFetch.preconnect }));
  try {
    await relay.ready;
    const signed = await emailSignIn(request, auth.sent, email);
    const cookie = sessionCookie(signed);
    const { user } = await signed.json() as { user: { id: string } };
    await bind(cookie);
    const stamp = new Date().toISOString();
    store.db.run(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
      VALUES ('fixture-link', '1', 'github', ?, ?, ?)`, [user.id, stamp, stamp]);
    const githubSignIn = async () => {
      const start = await request("/api/auth/sign-in/social", {
        provider: "github", disableRedirect: true, callbackURL: origin + "/admin", errorCallbackURL: origin + "/admin/sign-in",
      }, { headers: { Origin: origin } });
      expect(start.ok).toBeTrue();
      const result = await start.json() as { url: string };
      const state = new URL(result.url).searchParams.get("state")!;
      const stateCookie = start.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
      return request("/api/auth/callback/github?" + new URLSearchParams({ state, code: "fixture" }), undefined, {
        headers: { Cookie: stateCookie }, redirect: "manual",
      });
    };
    const linked = await githubSignIn();
    expect(linked.headers.get("Location")).toBe(origin + "/admin");
    expect(linked.headers.getSetCookie().some(value => /^better-auth\.session_token=/.test(value))).toBeTrue();
    expect((await call("/github/unlink", cookie, { id: "fixture-link" })).status).toBe(200);
    const blocked = await githubSignIn();
    expect(blocked.headers.get("Location")).toContain("account_not_linked");
    expect(blocked.headers.getSetCookie().some(value => /^better-auth\.session_token=/.test(value))).toBeFalse();
  } finally {
    fetchFixture.mockRestore();
    await relay.stop();
  }
});

test("linking GitHub goes through a page that names the account, also when the addresses differ", async () => {
  const auth = testAccountAuth();
  const origin = auth.options.origin;
  const store = new Store(":memory:");
  const relay = serveRelay({ dbPath: ":memory:", hostname: "127.0.0.1",
    accountAuth: { ...auth.options, github: { clientId: "fixture", clientSecret: "fixture" } } }, store);
  const { request, bind, call } = enrolled(relay, origin);
  const other = "other@example.test";
  const realFetch = globalThis.fetch;
  const mockFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token") return Promise.resolve(Response.json({ access_token: "fixture", token_type: "bearer" }));
    if (url === "https://api.github.com/user") return Promise.resolve(Response.json({ id: 1, login: "fixture", email: other }));
    if (url === "https://api.github.com/user/emails") return Promise.resolve(Response.json([{ email: other, verified: true, primary: true }]));
    return realFetch(input, init);
  };
  const fetchFixture = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockFetch, { preconnect: realFetch.preconnect }));
  try {
    await relay.ready;
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, "me@example.test"));
    await bind(cookie);
    const start = async () => new URL((await (await call("/github/link", cookie, {})).json() as { url: string }).url);
    const page = (url: URL) => request(url.pathname + url.search, undefined, { redirect: "manual" });
    const answer = (url: URL, decision: string, from = origin) => request(url.pathname, undefined, {
      method: "POST", redirect: "manual", headers: { Origin: from, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ticket: url.searchParams.get("ticket")!, decision }),
    });

    expect((await call("/google/link", cookie, {})).status).toBe(503);
    const cancelled = await start();
    expect(await (await page(cancelled)).text()).toContain("me@example.test");
    expect((await answer(cancelled, "allow", "https://evil.example")).status).toBe(403);
    expect(await (await answer(cancelled, "cancel")).text()).toContain("没有关联");
    expect(await (await answer(cancelled, "allow")).text()).toContain("已经失效");

    const link = await start();
    const shown = await page(link);
    expect(shown.headers.get("Content-Security-Policy")).toContain("form-action 'self' https://github.com;");
    const gone = await answer(link, "allow");
    expect(gone.status).toBe(303);
    const provider = new URL(gone.headers.get("Location")!);
    expect(provider.origin).toBe("https://github.com");
    const back = await request("/api/auth/callback/github?" + new URLSearchParams({ state: provider.searchParams.get("state")!, code: "fixture" }), undefined, {
      headers: { Cookie: gone.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ") }, redirect: "manual",
    });
    expect(back.headers.get("Location")).toBe(origin + "/v0/auth/oauth/linked?provider=github");
    // The browser that did this is not signed in by it.
    expect(back.headers.getSetCookie().some(value => /^better-auth\.session_token=[^;]/.test(value))).toBeFalse();
    const methods = await (await call("", cookie)).json() as { github: { id: string }[] };
    expect(methods).toMatchObject({ google: [], canLink: { github: true, google: false }, email: { address: "me@example.test" } });
    expect(methods.github).toHaveLength(1);

    // "返回 Bosun" leads back to where the person came from.
    const last = async (path: string) => (await request(path)).text();
    expect(await last("/v0/auth/oauth/linked?provider=github")).toContain('href="bosun://auth/callback"');
    expect(await last(`/v0/auth/oauth/linked?provider=github&web=${encodeURIComponent(origin)}`)).toContain(`href="${origin}/"`);
    expect(await last("/v0/auth/oauth/linked?provider=github&web=https%3A%2F%2Fevil.example")).toContain('href="bosun://auth/callback"');

    // Unlinked, then linked again on purpose.
    expect((await call("/github/unlink", cookie, { id: methods.github[0]!.id })).status).toBe(200);
    const again = await start();
    const second = new URL((await answer(again, "allow")).headers.get("Location")!);
    expect(second.searchParams.get("state")).not.toBe(provider.searchParams.get("state"));
  } finally {
    fetchFixture.mockRestore();
    await relay.stop();
  }
});

test.skipIf(!testPostgresUrl)("only one of two concurrent removals succeeds with no usable email (PostgreSQL)", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try { await assertLastMethod(await testPostgresStore(database.url)); }
  finally { await database.close(); }
});
