import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, createDevice, genesisEntry, joinRequest } from "@bosun/identity";
import { parseBootstrapEmail } from "./accounts.ts";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { sql } from "drizzle-orm";
import { Store } from "./store.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";
import { serveRelay, startRelay } from "./server.ts";

async function assertGenesis(makeRelay: (auth: ReturnType<typeof testAccountAuth>) => Promise<ReturnType<typeof serveRelay>>) {
  const auth = testAccountAuth("open");
  const relay = await makeRelay(auth);
  try {
    await relay.ready;
    const request = webRequests(relay);
    const owner = sessionCookie(await emailSignIn(request, auth.sent, "owner@example.test"));
    const other = sessionCookie(await emailSignIn(request, auth.sent, "other@example.test"));
    const { keys } = createAccount();
    const proof = joinRequest(createDevice("client"), keys.account);
    const genesis = genesisEntry(keys, proof, 1);
    const bytes = JSON.stringify(genesis);
    const post = (cookie: string, body: string) => request("/v0/accounts", undefined, {
      method: "POST", headers: { cookie, "Content-Type": "application/json" }, body,
    });
    const responses = await Promise.all([post(owner, bytes), post(owner, bytes)]);
    expect(responses.map(result => result.status).sort()).toEqual([200, 201]);
    for (const response of responses) expect(await response.json()).toEqual({ accountId: keys.account });
    expect((await post(other, bytes)).status).toBe(409);
    const differentEntry = await post(owner, JSON.stringify(genesisEntry(keys, proof, 2)));
    expect(differentEntry.status).toBe(409);
    expect(await differentEntry.json()).toEqual({ error: "account_exists" });
    const { v, ...remaining } = genesis;
    const differentBytes = await post(owner, JSON.stringify({ ...remaining, v }));
    expect(differentBytes.status).toBe(409);
    expect(await differentBytes.json()).toEqual({ error: "account_exists" });
    expect((await post(owner, bytes.replace(/^\{/, '{"at":"unvalidated value",'))).status).toBe(400);
    expect([...await relay.store.devEntries(keys.account)]).toEqual([{ seq: 1, envelope: bytes }]);
    expect(await (await request("/v0/accounts", undefined, { headers: { cookie: other } })).json()).toBeNull();
  } finally {
    await relay.stop();
  }
}

test("only the same signed-in user can repeat the exact stored genesis bytes (SQLite)", () =>
  assertGenesis(async auth => startRelay({ dbPath: ":memory:", accountAuth: auth.options })));

test.skipIf(!testPostgresUrl)("only the same signed-in user can repeat the exact stored genesis bytes (PostgreSQL)", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try {
    await assertGenesis(async auth => {
      const store = await testPostgresStore(database.url);
      return serveRelay({ dbPath: ":memory:", accountAuth: auth.options }, store);
    });
  } finally {
    await database.close();
  }
});

test.skipIf(!testPostgresUrl)("PostgreSQL assigns exactly one first admin and enforces invites and disabled sessions", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try {
    const auth = testAccountAuth();
    const store = await testPostgresStore(database.url);
    const relay = serveRelay({ dbPath: ":memory:", accountAuth: auth.options }, store);
    try {
      await relay.ready;
      const request = webRequests(relay);
      const emails = ["first@example.test", "second@example.test"];
      for (const email of emails) {
        expect((await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
        expect(auth.sent.has(email)).toBeTrue();
      }
      const responses = await Promise.all(emails.map(email =>
        request("/api/auth/sign-in/email-otp", { email, otp: auth.sent.get(email) }),
      ));
      expect(responses.map(response => response.status).sort()).toEqual([200, 403]);
      const adminCookie = sessionCookie(responses.find(response => response.ok)!);
      const users = await store.db.execute<{ userId: string }>(sql`SELECT "userId" FROM relay_admin`);
      expect(users).toHaveLength(1);
      const form = (path: string, body: Record<string, string>) => request(path, undefined, {
        method: "POST", headers: { cookie: adminCookie, Origin: auth.options.origin },
        body: new URLSearchParams(body), redirect: "manual",
      });
      const email = "invited@example.test";
      expect((await form("/admin/invite", { email })).status).toBe(303);
      const member = sessionCookie(await emailSignIn(request, auth.sent, email));
      const { keys } = createAccount();
      const proof = joinRequest(createDevice("client"), keys.account);
      const genesis = genesisEntry(keys, proof, 1);
      expect((await request("/v0/accounts", genesis, { headers: { cookie: member } })).status).toBe(201);
      expect((await form("/admin/disable", { account: keys.account })).status).toBe(303);
      expect((await request("/v0/accounts", undefined, { headers: { cookie: member } })).status).toBe(401);
      expect((await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
      const blocked = await request("/api/auth/sign-in/email-otp", { email, otp: auth.sent.get(email) });
      expect(blocked.ok).toBeFalse();
      const [account] = await store.db.execute<{ userId: string }>(
        sql`SELECT "userId" FROM relay_accounts WHERE "accountId" = ${keys.account}`,
      );
      await expect(store.db.execute(sql`
        INSERT INTO "session" (id, "userId", token, "createdAt", "updatedAt", "expiresAt")
        VALUES ('stale-login', ${account!.userId}, 'test-only-token', now(), now(), now())
      `).execute()).rejects.toHaveProperty("cause.message", "Account disabled");
    } finally {
      await relay.stop();
    }
  } finally {
    await database.close();
  }
});

test("CLI sign-in is browser-approved, redeemed once, and scoped to one machine announcement", async () => {
  const auth = testAccountAuth("open");
  let now = Date.now();
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options, now: () => now });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const cookie = sessionCookie(await emailSignIn(request, auth.sent, "owner@example.test"));
    const other = sessionCookie(await emailSignIn(request, auth.sent, "other@example.test"));
    const { keys } = createAccount();
    const client = createDevice("client");
    const machine = createDevice("machine");
    const headers = { cookie, Origin: auth.options.origin };
    expect((await request("/v0/accounts", genesisEntry(keys, joinRequest(client, keys.account), 1), { headers })).status).toBe(201);

    const started = await request("/v0/machine-sign-in/start", { device: machine.device });
    expect(started.status).toBe(200);
    const { poll, userCode, intervalMs } = await started.json();
    const pollCLI = () => request("/v0/machine-sign-in/poll", { poll });
    expect(await (await pollCLI()).json()).toEqual({ pending: true });
    expect((await pollCLI()).status).toBe(429);

    const approve = (session: string, origin: string) => request("/admin/machine-sign-in", undefined, {
      method: "POST", headers: { cookie: session, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: userCode }),
    });
    expect((await approve(cookie, "https://example.test")).status).toBe(403);
    expect((await approve(other, auth.options.origin)).status).toBe(403);
    expect((await (await approve(cookie, auth.options.origin)).text()).includes("CLI sign-in approved")).toBe(true);
    now += intervalMs;
    const binding = await (await pollCLI()).json();
    expect(binding.account).toBe(keys.account);
    expect((await pollCLI()).status).toBe(410);

    const scoped = { Origin: auth.options.origin, Authorization: `BosunMachine ${binding.session}` };
    expect((await request("/v0/accounts", undefined, { headers: scoped })).status).toBe(401);
    const announce = (device: string, role: string) => request("/v0/join-announcements", {
      v: 0, t: "join_announce", rv: "AAAAAAAAAAAAAAAAAAAAAA", device, role, expiresAt: now + 10_000,
    }, { headers: scoped });
    expect((await announce(client.device, "machine")).status).toBe(403);
    expect((await announce(machine.device, "client")).status).toBe(403);
    expect((await announce(machine.device, "machine")).status).toBe(410); // No such rendezvous.
    expect((await announce(machine.device, "machine")).status).toBe(401);
  } finally {
    await relay.stop();
  }
});

test("email reset consumes fresh proof for one old account and installs a new signed genesis", async () => {
  const auth = testAccountAuth("open");
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const login = async () => sessionCookie(await emailSignIn(request, auth.sent, "owner@example.test"));
    const genesis = () => {
      const { keys } = createAccount();
      return genesisEntry(keys, joinRequest(createDevice("client"), keys.account), Date.now());
    };
    const old = genesis(), replacement = genesis();
    const oldCookie = await login();
    const headers = (cookie: string) => ({ cookie, Origin: auth.options.origin });
    expect((await request("/v0/accounts", old, { headers: headers(oldCookie) })).status).toBe(201);
    const reset = (cookie: string, body: unknown = replacement) =>
      request("/v0/accounts/reset", body, { headers: headers(cookie) });
    expect((await reset("")).status).toBe(401);
    expect((await reset(oldCookie)).status).toBe(403);
    const stale = await login();
    relay.store.db.run('UPDATE session SET "createdAt" = ?', [new Date(Date.now() - 600_000).toISOString()]);
    expect((await reset(stale)).status).toBe(403);
    const current = await login();
    expect((await request("/v0/accounts/reset", replacement, { headers: { cookie: current, Origin: "https://other.invalid" } })).status).toBe(403);
    expect((await reset(current, {})).status).toBe(400);
    expect((await reset(current)).status).toBe(201);
    expect(await (await request("/v0/accounts", undefined, { headers: headers(current) })).json()).toHaveProperty("accountId", replacement.account);
    expect(relay.store.db.query("SELECT disabled FROM relay_accounts WHERE accountId=?").get(old.account)).toEqual({disabled: 1});
    expect((await request("/v0/accounts", undefined, { headers: headers(oldCookie) })).status).toBe(401);
    expect((await reset(current, genesis())).status).toBe(403);
    expect([...relay.store.devEntries(replacement.account)]).toHaveLength(1);
  } finally { await relay.stop(); }
});

test.skipIf(!testPostgresUrl)("PostgreSQL replaces the signed genesis once per fresh email proof", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try {
    const auth = testAccountAuth("open");
    const store = await testPostgresStore(database.url);
    const relay = serveRelay({ dbPath: ":memory:", accountAuth: auth.options }, store);
    try {
      await relay.ready;
      const request = webRequests(relay);
      const login = async () => ({ cookie: sessionCookie(await emailSignIn(request, auth.sent, "owner@example.test")), Origin: auth.options.origin });
      const genesis = () => {
        const { keys } = createAccount();
        return genesisEntry(keys, joinRequest(createDevice("client"), keys.account), Date.now());
      };
      const old = genesis(), replacement = genesis(), headers = await login();
      expect((await request("/v0/accounts", old, { headers })).status).toBe(201);
      expect((await request("/v0/accounts/reset", replacement, { headers })).status).toBe(403);
      const fresh = await login();
      expect((await request("/v0/accounts/reset", replacement, { headers: fresh })).status).toBe(201);
      expect((await request("/v0/accounts/reset", genesis(), { headers: fresh })).status).toBe(403);
      expect((await request("/v0/accounts", undefined, { headers })).status).toBe(401);
      expect(await store.devEntries(replacement.account)).toHaveLength(1);
    } finally { await relay.stop(); }
  } finally { await database.close(); }
});

test("parseBootstrapEmail normalizes valid emails and fails closed on invalid values", async () => {
  expect(parseBootstrapEmail(undefined)).toBeUndefined();
  expect(parseBootstrapEmail("")).toBeUndefined();
  expect(parseBootstrapEmail("   ")).toBeUndefined();
  expect(parseBootstrapEmail("Admin@Example.com")).toBe("admin@example.com");
  expect(parseBootstrapEmail("  Admin+Beta@Bosun.Test  ")).toBe("admin+beta@bosun.test");

  for (const invalid of [
    "not-an-email",
    "a@b.com,c@d.com",
    "a@b.com;c@d.com",
    "Admin <admin@example.com>",
    "admin@example.com\n",
    "admin@example.com\r",
    "admin @example.com",
    "@example.com",
    "admin@",
    "admin@localhost",
    "admin@.example.com",
    "admin@example..com",
    ".admin@example.com",
    "admin.@example.com",
    "a".repeat(65) + "@example.com",
    "a@" + "b".repeat(250) + ".com",
  ]) {
    expect(() => parseBootstrapEmail(invalid)).toThrow("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");
  }

  const auth = testAccountAuth("invite");
  expect(() => startRelay({
    dbPath: ":memory:",
    accountAuth: { ...auth.options, bootstrapEmail: "bad-email" },
  })).toThrow("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");

  const dir = mkdtempSync(join(tmpdir(), "bosun-bootstrap-email-env-"));
  const tokenFile = join(dir, "dev-token");
  try {
    await Bun.write(tokenFile, "synthetic-token");
    const bad = Bun.spawnSync([process.execPath, "src/main.ts"], {
      cwd: import.meta.dir + "/..",
      env: {
        BOSUN_SHARED_TOKEN_RELAY: "1",
        BOSUN_API_DEV_TOKEN_FILE: tokenFile,
        BOSUN_API_BOOTSTRAP_EMAIL: "a@example.com,b@example.com",
        PORT: "0",
      },
    });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr.toString()).toContain("BOSUN_API_BOOTSTRAP_EMAIL must be a valid email address");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function assertBootstrapEmailEnforcement(
  makeRelay: (auth: ReturnType<typeof testAccountAuth>, extra: { bootstrapEmail: string }) => Promise<ReturnType<typeof serveRelay>>,
) {
  const auth = testAccountAuth("invite");
  const bootstrapInput = "  Admin@Bosun.Test  ";
  const bootstrapNormalized = "admin@bosun.test";
  let oauthProfile = { id: 101, email: "other@example.com", verified: true };
  const realFetch = globalThis.fetch;
  const mockFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      return Promise.resolve(Response.json({ access_token: "fixture-token", token_type: "bearer" }));
    }
    if (url === "https://api.github.com/user") {
      return Promise.resolve(Response.json({ id: oauthProfile.id, login: "fixture-user", email: oauthProfile.email }));
    }
    if (url === "https://api.github.com/user/emails") {
      return Promise.resolve(Response.json([{ email: oauthProfile.email, verified: oauthProfile.verified, primary: true }]));
    }
    return realFetch(input, init);
  };
  const fetchFixture = spyOn(globalThis, "fetch").mockImplementation(Object.assign(mockFetch, { preconnect: realFetch.preconnect }));
  const relay = await makeRelay(auth, { bootstrapEmail: bootstrapInput });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const origin = auth.options.origin;
    const countUsers = async () => relay.store instanceof Store
      ? relay.store.db.query<{ count: number }, []>('SELECT count(*) AS count FROM "user"').get()!.count
      : Number((await relay.store.db.execute<{ count: string }>(sql`SELECT count(*)::text AS count FROM "user"`))[0]!.count);
    const countAdmins = async () => relay.store instanceof Store
      ? relay.store.db.query<{ count: number }, []>("SELECT count(*) AS count FROM relay_admin").get()!.count
      : Number((await relay.store.db.execute<{ count: string }>(sql`SELECT count(*)::text AS count FROM relay_admin`))[0]!.count);
    const countVerifications = async (email: string) => relay.store instanceof Store
      ? relay.store.db.query<{ count: number }, [string]>("SELECT count(*) AS count FROM verification WHERE identifier = ?").get(`sign-in-otp-${email}`)!.count
      : Number((await relay.store.db.execute<{ count: string }>(sql`SELECT count(*)::text AS count FROM verification WHERE identifier = ${`sign-in-otp-${email}`}`))[0]!.count);
    const githubAttempt = async () => {
      const start = await request("/api/auth/sign-in/social", {
        provider: "github", disableRedirect: true, callbackURL: origin + "/admin", errorCallbackURL: origin + "/admin/sign-in",
      }, { headers: { Origin: origin } });
      expect(start.ok).toBeTrue();
      const { url } = await start.json() as { url: string };
      const state = new URL(url).searchParams.get("state")!;
      const stateCookie = start.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
      return request("/api/auth/callback/github?" + new URLSearchParams({ state, code: "fixture" }), undefined, {
        headers: { Cookie: stateCookie }, redirect: "manual",
      });
    };

    // 1. Wrong first user: OTP delivery is suppressed (no mail sent, no verification row retained).
    const wrongSend = await request("/api/auth/email-otp/send-verification-otp", { email: "other@example.com", type: "sign-in" });
    expect(wrongSend.status).toBe(200);
    expect(auth.sent.has("other@example.com")).toBe(false);
    expect(await countVerifications("other@example.com")).toBe(0);
    expect((await request("/api/auth/sign-in/email-otp", { email: "other@example.com", otp: "123456" })).status).toBe(400);
    expect(await countUsers()).toBe(0);
    expect(await countAdmins()).toBe(0);

    // 2. Wrong first user via OAuth signup (even with verified email) is rejected without creating user/admin/session.
    oauthProfile = { id: 101, email: "other@example.com", verified: true };
    const wrongOauth = await githubAttempt();
    expect(wrongOauth.headers.getSetCookie().some(value => /^better-auth\.session_token=/.test(value))).toBeFalse();
    expect(await countUsers()).toBe(0);
    expect(await countAdmins()).toBe(0);

    // 2b. Even if a direct DB insert attempts to create a verified non-bootstrap user before admin exists, SQLite trigger / PG guard rejects it.
    if (relay.store instanceof Store) {
      const sqliteDb = relay.store.db;
      expect(() => sqliteDb.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, 1, 1)',
      ).run("rogue-user", "Rogue", "other@example.com")).toThrow("Registration unavailable");
    } else {
      // Seed a real hashed OTP for wrong email and verify sign-in/email-otp returns 403 Registration unavailable!
      const otpHash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("654321"))).toString("base64url");
      await relay.store.db.execute(sql`
        INSERT INTO "verification" (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
        VALUES ('seed-wrong-otp', 'sign-in-otp-other@example.com', ${`${otpHash}:0`}, now() + interval '5 minutes', now(), now())
      `);
      const forgedSignIn = await request("/api/auth/sign-in/email-otp", { email: "other@example.com", otp: "654321" });
      expect(forgedSignIn.status).toBe(403);
    }
    expect(await countUsers()).toBe(0);
    expect(await countAdmins()).toBe(0);

    // 3. Bootstrap email with unverified OAuth email is ALSO rejected (no verification bypass).
    oauthProfile = { id: 102, email: bootstrapNormalized, verified: false };
    const unverifiedBootstrapOauth = await githubAttempt();
    expect(unverifiedBootstrapOauth.headers.getSetCookie().some(value => /^better-auth\.session_token=/.test(value))).toBeFalse();
    expect(await countUsers()).toBe(0);
    expect(await countAdmins()).toBe(0);

    // 4. Correct normalized bootstrap email (mixed case) receives OTP, still requires real OTP verification, and becomes admin.
    const adminSend = await request("/api/auth/email-otp/send-verification-otp", { email: "Admin@Bosun.Test", type: "sign-in" });
    expect(adminSend.status).toBe(200);
    const adminOtp = auth.sent.get(bootstrapNormalized);
    expect(adminOtp).toBeDefined();
    const wrongOtp = adminOtp === "000000" ? "111111" : "000000";
    expect((await request("/api/auth/sign-in/email-otp", { email: "Admin@Bosun.Test", otp: wrongOtp })).status).toBe(400);
    expect(await countAdmins()).toBe(0);

    const adminSignIn = await request("/api/auth/sign-in/email-otp", { email: "Admin@Bosun.Test", otp: adminOtp });
    expect(adminSignIn.status).toBe(200);
    const adminCookie = sessionCookie(adminSignIn);
    expect(await countUsers()).toBe(1);
    expect(await countAdmins()).toBe(1);

    // 5. After admin exists, normal invite policy applies: uninvited users rejected for BOTH OTP delivery and OAuth signup.
    const uninvitedSend = await request("/api/auth/email-otp/send-verification-otp", { email: "uninvited@example.com", type: "sign-in" });
    expect(uninvitedSend.status).toBe(200);
    expect(auth.sent.has("uninvited@example.com")).toBe(false);
    expect(await countVerifications("uninvited@example.com")).toBe(0);

    oauthProfile = { id: 103, email: "uninvited@example.com", verified: true };
    const uninvitedOauth = await githubAttempt();
    expect(uninvitedOauth.headers.getSetCookie().some(value => /^better-auth\.session_token=/.test(value))).toBeFalse();
    expect(await countUsers()).toBe(1);

    // 6. Admin can invite a second user, who can then sign in via normal verification and is NOT an admin.
    const inviteRes = await request("/admin/invite", undefined, {
      method: "POST",
      headers: { cookie: adminCookie, Origin: origin },
      body: new URLSearchParams({ email: "invited@example.com" }),
      redirect: "manual",
    });
    expect(inviteRes.status).toBe(303);
    const memberCookie = sessionCookie(await emailSignIn(request, auth.sent, "invited@example.com"));
    expect(await countUsers()).toBe(2);
    expect(await countAdmins()).toBe(1);
    const memberInvite = await request("/admin/invite", undefined, {
      method: "POST",
      headers: { cookie: memberCookie, Origin: origin },
      body: new URLSearchParams({ email: "third@example.com" }),
      redirect: "manual",
    });
    expect(memberInvite.status).toBe(403);

    // 7. After an admin exists, bootstrapEmail no longer grants special signup privileges even if that email is unused.
    if (relay.store instanceof Store) {
      relay.store.db.query('UPDATE "user" SET email = ? WHERE email = ?').run("renamed-admin@bosun.test", bootstrapNormalized);
    } else {
      await relay.store.db.execute(sql`UPDATE "user" SET email = 'renamed-admin@bosun.test' WHERE email = ${bootstrapNormalized}`);
    }
    auth.sent.delete(bootstrapNormalized);
    const postAdminBootstrapSend = await request("/api/auth/email-otp/send-verification-otp", { email: bootstrapNormalized, type: "sign-in" });
    expect(postAdminBootstrapSend.status).toBe(200);
    expect(auth.sent.has(bootstrapNormalized)).toBe(false);
    oauthProfile = { id: 104, email: bootstrapNormalized, verified: true };
    const postAdminBootstrapOauth = await githubAttempt();
    expect(postAdminBootstrapOauth.headers.getSetCookie().some(value => /^better-auth\.session_token=/.test(value))).toBeFalse();
    expect(await countUsers()).toBe(2);
  } finally {
    fetchFixture.mockRestore();
    await relay.stop();
  }
}

test("BOSUN_API_BOOTSTRAP_EMAIL restricts initial admin OTP delivery and OAuth/email user creation, then preserves invite policy (SQLite)", () =>
  assertBootstrapEmailEnforcement(async (auth, { bootstrapEmail }) => startRelay({
    dbPath: ":memory:",
    accountAuth: {
      ...auth.options,
      bootstrapEmail,
      github: { clientId: "fixture", clientSecret: "fixture" },
    },
  })));

test.skipIf(!testPostgresUrl)("BOSUN_API_BOOTSTRAP_EMAIL restricts initial admin OTP delivery and OAuth/email user creation, then preserves invite policy (PostgreSQL transaction mode)", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try {
    await assertBootstrapEmailEnforcement(async (auth, { bootstrapEmail }) => startPostgresAccount({
      hostname: "127.0.0.1",
      dbPath: ":memory:",
      accountAuth: {
        ...auth.options,
        bootstrapEmail,
        github: { clientId: "fixture", clientSecret: "fixture" },
      },
    }, database.url, () => {}, undefined, { poolMode: "transaction" }));
  } finally {
    await database.close();
  }
});

function ipRequests(relay: Pick<ReturnType<typeof startRelay>, "port">, clientIp: string) {
  const base = webRequests(relay);
  return (path: string, body?: unknown, extra: RequestInit = {}) =>
    base(path, body, { ...extra, headers: { "x-test-client-ip": clientIp, ...extra.headers } });
}

test("OTP send enforces 60s per-mailbox cooldown without invalidating the original valid OTP", async () => {
  const auth = testAccountAuth("open");
  let now = 1_750_000_000_000;
  let sendCount = 0;
  const sentCodes: string[] = [];
  const relay = startRelay({
    dbPath: ":memory:",
    pairIpHeader: "x-test-client-ip",
    now: () => now,
    accountAuth: {
      ...auth.options,
      rateLimit: true,
      async sendEmail({ email, otp }) {
        sendCount += 1;
        sentCodes.push(otp);
        auth.sent.set(email, otp);
      },
    },
  });
  try {
    await relay.ready;
    const request = ipRequests(relay, "198.51.100.1");
    const email = "owner@example.test";

    const first = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(first.status).toBe(200);
    expect(sendCount).toBe(1);
    const originalOtp = sentCodes[0]!;
    expect(originalOtp).toMatch(/^\d{6}$/);

    // Immediate resend within 60s returns 429 + Retry-After and does NOT invoke sendEmail or rotate OTP.
    const blocked = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Cache-Control")).toBe("no-store");
    const retryHeader = Number(blocked.headers.get("Retry-After"));
    expect(retryHeader).toBe(60);
    expect(await blocked.json()).toEqual({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 60 });
    expect(sendCount).toBe(1);

    // Partial elapsed time returns accurate remaining seconds.
    now += 25_500;
    const midCooldown = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(midCooldown.status).toBe(429);
    expect(midCooldown.headers.get("Retry-After")).toBe("35");
    expect(await midCooldown.json()).toEqual({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 35 });
    expect(sendCount).toBe(1);

    // Original OTP from send #1 MUST remain completely valid and verifiable with 200!
    const verify = await request("/api/auth/sign-in/email-otp", { email, otp: originalOtp });
    expect(verify.status).toBe(200);
    expect(sessionCookie(verify)).toContain("better-auth.session_token=");

    // After full 60s elapses, a new OTP send is permitted again.
    now += 34_500;
    const afterCooldown = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(afterCooldown.status).toBe(200);
    expect(sendCount).toBe(2);
  } finally {
    await relay.stop();
  }
});

test("OTP cooldown treats normalized mailbox variants as the same mailbox", async () => {
  const auth = testAccountAuth("open");
  let now = 1_750_000_000_000;
  let sendCount = 0;
  const relay = startRelay({
    dbPath: ":memory:",
    pairIpHeader: "x-test-client-ip",
    now: () => now,
    accountAuth: {
      ...auth.options,
      rateLimit: true,
      async sendEmail({ email, otp }) {
        sendCount += 1;
        auth.sent.set(email, otp);
      },
    },
  });
  try {
    await relay.ready;
    const request = ipRequests(relay, "198.51.100.2");

    const first = await request("/api/auth/email-otp/send-verification-otp", {
      email: "Admin@Example.com",
      type: "sign-in",
    });
    expect(first.status).toBe(200);
    expect(sendCount).toBe(1);

    const padded = await request("/api/auth/email-otp/send-verification-otp", {
      email: "  admin@example.com  ",
      type: "sign-in",
    });
    expect(padded.status).toBe(429);
    expect(padded.headers.get("Retry-After")).toBe("60");
    expect(await padded.json()).toEqual({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 60 });
    expect(sendCount).toBe(1);

    const upper = await request("/api/auth/email-otp/send-verification-otp", {
      email: "ADMIN@EXAMPLE.COM",
      type: "sign-in",
    });
    expect(upper.status).toBe(429);
    expect(upper.headers.get("Retry-After")).toBe("60");
    expect(sendCount).toBe(1);
  } finally {
    await relay.stop();
  }
});

test("OTP send serializes concurrent requests atomically for the same mailbox", async () => {
  const auth = testAccountAuth("open");
  const now = 1_750_000_000_000;
  let sendCount = 0;
  let releaseSend!: () => void;
  const gate = new Promise<void>(resolve => { releaseSend = resolve; });
  let firstEntered!: () => void;
  const entered = new Promise<void>(resolve => { firstEntered = resolve; });

  const relay = startRelay({
    dbPath: ":memory:",
    pairIpHeader: "x-test-client-ip",
    now: () => now,
    accountAuth: {
      ...auth.options,
      rateLimit: true,
      async sendEmail({ email, otp }) {
        sendCount += 1;
        if (sendCount === 1) {
          firstEntered();
          await gate;
        }
        auth.sent.set(email, otp);
      },
    },
  });
  try {
    await relay.ready;
    const request = ipRequests(relay, "198.51.100.3");
    const email = "concurrent@example.test";

    const req1 = request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    await Promise.race([
      entered,
      req1.then(r => { throw new Error(`req1 settled before entering sendEmail: ${r.status}`); }),
    ]);
    const req2 = request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    const req3 = request("/api/auth/email-otp/send-verification-otp", { email: "  CONCURRENT@example.test ", type: "sign-in" });
    await Bun.sleep(15);
    releaseSend();

    const responses = await Promise.all([req1, req2, req3]);
    expect(sendCount).toBe(1);
    expect(responses.map(r => r.status).sort((a, b) => a - b)).toEqual([200, 429, 429]);
    for (const r of responses) {
      if (r.status === 429) {
        const retryAfter = Number(r.headers.get("Retry-After"));
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(60);
        expect(await r.json()).toEqual({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter });
      }
    }
  } finally {
    releaseSend();
    await relay.stop();
  }
});

test("OTP cooldown applies identically to unknown/uninvited mailboxes without enumeration", async () => {
  const auth = testAccountAuth("invite");
  const now = 1_750_000_000_000;
  let sendCount = 0;
  const relay = startRelay({
    dbPath: ":memory:",
    pairIpHeader: "x-test-client-ip",
    now: () => now,
    accountAuth: {
      ...auth.options,
      bootstrapEmail: "admin@example.test",
      rateLimit: true,
      async sendEmail({ email, otp }) {
        sendCount += 1;
        auth.sent.set(email, otp);
      },
    },
  });
  try {
    await relay.ready;
    const request = ipRequests(relay, "198.51.100.4");
    const unknown = "uninvited@example.test";

    const first = await request("/api/auth/email-otp/send-verification-otp", { email: unknown, type: "sign-in" });
    expect(first.status).toBe(200);
    expect(sendCount).toBe(0);
    expect(auth.sent.has(unknown)).toBe(false);

    const second = await request("/api/auth/email-otp/send-verification-otp", { email: unknown, type: "sign-in" });
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe("60");
    expect(await second.json()).toEqual({ error: "rate_limit", code: "OTP_COOLDOWN", retryAfter: 60 });
    expect(sendCount).toBe(0);
  } finally {
    await relay.stop();
  }
});

test("OTP cooldown releases on transient mail delivery failure (503) so immediate retry succeeds", async () => {
  const auth = testAccountAuth("open");
  const now = 1_750_000_000_000;
  let attempts = 0;
  const relay = startRelay({
    dbPath: ":memory:",
    pairIpHeader: "x-test-client-ip",
    now: () => now,
    accountAuth: {
      ...auth.options,
      rateLimit: true,
      async sendEmail({ email, otp }) {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("SMTP transient failure");
        }
        auth.sent.set(email, otp);
      },
    },
  });
  try {
    await relay.ready;
    const request = ipRequests(relay, "198.51.100.5");
    const email = "retry@example.test";

    const failed = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(failed.status).toBe(503);
    expect(attempts).toBe(1);
    expect(auth.sent.has(email)).toBe(false);

    // Immediate retry must NOT be blocked by cooldown and must deliver the OTP.
    const retried = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(retried.status).toBe(200);
    expect(attempts).toBe(2);
    const deliveredOtp = auth.sent.get(email);
    expect(deliveredOtp).toMatch(/^\d{6}$/);

    // Subsequent resend after the successful delivery IS blocked by the 60s cooldown.
    const blockedAfterSuccess = await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    expect(blockedAfterSuccess.status).toBe(429);
    expect(blockedAfterSuccess.headers.get("Retry-After")).toBe("60");

    // And the delivered OTP verifies cleanly.
    const verify = await request("/api/auth/sign-in/email-otp", { email, otp: deliveredOtp });
    expect(verify.status).toBe(200);
  } finally {
    await relay.stop();
  }
});

test("/v0/machine-sign-in/email/start returns Retry-After on 429", async () => {
  const auth = testAccountAuth("open");
  const relay = startRelay({
    dbPath: ":memory:",
    pairIpHeader: "x-test-client-ip",
    accountAuth: { ...auth.options, rateLimit: true },
  });
  try {
    await relay.ready;
    const request = ipRequests(relay, "198.51.100.6");
    const machine = createDevice("machine");
    const body = { email: "machine@example.test", device: machine.device };

    const first = await request("/v0/machine-sign-in/email/start", body);
    expect(first.status).toBe(200);

    const second = await request("/v0/machine-sign-in/email/start", body);
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe("60");
  } finally {
    await relay.stop();
  }
});
