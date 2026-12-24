import { expect, test } from "bun:test";
import { createAccount, createDevice, genesisEntry, joinRequest } from "@bosun/identity";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { sql } from "drizzle-orm";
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
