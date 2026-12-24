import { expect, mock, spyOn, test } from "bun:test";
import { createAccount, createDevice, genesisEntry, joinRequest } from "@bosun/identity";
import { sql } from "drizzle-orm";
import { Store } from "./store.ts";
import { sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { startPostgresAccount } from "./postgres-account.ts";
import { startRelay } from "./server.ts";
import { configureStagingOtp, isPrivateStagingOtp, randomEmailOtp, stagingEmailHeader, stagingEmails, stagingOtp, stagingOtpConfig, stagingOtpHeader } from "./staging-otp.ts";
import { testPostgresDatabase, testPostgresUrl } from "./test-postgres.ts";
import { testerAddressAttempts, testerTotalAttempts } from "./staging-otp-state.ts";

const staging = {
  BOSUN_ACCOUNT_FIXED_OTP: "1",
  BOSUN_DEPLOYMENT_ENV: "staging",
  BOSUN_ACCOUNT_ORIGIN: "https://bosun-relay.douni.one",
};

test.each([undefined, "0"])("fixed OTP stays disabled with flag %s", flag => {
  const warn = mock();
  expect(configureStagingOtp({ ...staging, BOSUN_ACCOUNT_FIXED_OTP: flag }, warn)).toBe(false);
  expect(warn).not.toHaveBeenCalled();
});

test.each([undefined, "", "qa", "development"])("fixed OTP requires an explicit staging or preview name (%s)", name => {
  expect(() => configureStagingOtp({ ...staging, BOSUN_DEPLOYMENT_ENV: name })).toThrow("requires BOSUN_DEPLOYMENT_ENV");
});

test("the account process exits before loading credentials when BOSUN_DEPLOYMENT_ENV signals production", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", import.meta.dir + "/main.ts"], {
      env: { ...staging, BOSUN_DEPLOYMENT_ENV: "production" }, stdout: "pipe", stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(exit).not.toBe(0);
    expect(stdout).not.toContain("listening");
    expect(stderr).toContain("Fixed email OTP is forbidden in production");
});

test("hosting platform environment labels do not decide fixed OTP", () => {
  const warn = mock();
  expect(configureStagingOtp({ ...staging, BERTH: "1", BERTH_ENV: "production", BERTH_ENVIRONMENT: "production",
    NODE_ENV: "production", BERTH_PUBLIC_URL: "https://relay-staging-production.example.test" }, warn)).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
});

test.each([
  undefined, "https://relay-production.example.test", "https://production.preview.example.test",
  "https://bosun.example.test", "http://staging.example.test", "https://staging.example.test/",
  "http://bosun-relay.douni.one", "https://other.douni.one", "https://bosun-relay.evumi.dev",
])("fixed OTP rejects an unsafe or ambiguous account origin (%s)", origin => {
  expect(() => configureStagingOtp({ ...staging, BOSUN_ACCOUNT_ORIGIN: origin })).toThrow("matching staging account origin");
});

test("fixed OTP rejects an unused relay origin", () => {
  expect(() => configureStagingOtp({ ...staging, BOSUN_LIVE_RELAY_ORIGIN: "wss://production.example.test" })).toThrow("requires split routing");
});

test("fixed OTP split routing accepts a separate WSS port on the staging account host", () => {
  const warn = mock();
  expect(configureStagingOtp({ ...staging, BOSUN_ACCOUNT_RELAY_TRANSPORT: "1",
    BOSUN_LIVE_RELAY_ORIGIN: "wss://bosun-relay.douni.one:8443" }, warn)).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
});

test.each([
  undefined, "wss://production.example.test:8443", "wss://other-staging.example.test:8443",
  "wss://bosun-relay.douni.one", "ws://bosun-relay.douni.one:8443",
  "wss://bosun-relay.douni.one:8443/ws",
])("fixed OTP rejects an unsafe split relay origin (%s)", live => {
  expect(() => configureStagingOtp({ ...staging, BOSUN_ACCOUNT_RELAY_TRANSPORT: "1",
    BOSUN_LIVE_RELAY_ORIGIN: live })).toThrow("requires a distinct WSS port on the staging account host");
});

test("the flag must be explicit", () => {
  expect(() => configureStagingOtp({ ...staging, BOSUN_ACCOUNT_FIXED_OTP: "true" })).toThrow("must be 0 or 1");
});

test("a valid staging or preview configuration logs a startup warning", () => {
  const warn = mock();
  expect(configureStagingOtp(staging, warn)).toBe(true);
  expect(configureStagingOtp({ ...staging, BOSUN_DEPLOYMENT_ENV: "preview" }, warn)).toBe(true);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("WARNING: BOSUN STAGING FIXED EMAIL OTP ACTIVE"));
});

test("fixture-only staging accepts the fixed OTP for exactly three addresses", async () => {
  const auth = testAccountAuth("open");
  const { sendEmail: _unused, ...accountAuth } = auth.options;
  const relay = startRelay({ dbPath: ":memory:", accountAuth: { ...accountAuth, stagingFixedOtp: true } });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const health = await request("/health");
    expect(health.headers.get(stagingOtpHeader)).toBe("1");
    expect(health.headers.get(stagingEmailHeader)).toBeNull();
    async function send(email: string) {
      return request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
    }
    for (const email of stagingEmails) {
      expect((await send(email)).ok).toBe(true);
      const signIn = (otp: string) => request("/api/auth/sign-in/email-otp", { email, otp });
      expect((await signIn("121213")).ok).toBe(false);
      const cookie = sessionCookie(await signIn(stagingOtp));
      expect((await signIn(stagingOtp)).ok).toBe(false);
      const admin = await request("/admin/invite", undefined, {
        method: "POST", headers: { cookie, Origin: auth.options.origin },
        body: new URLSearchParams({ email: "someone@example.test" }),
      });
      expect(admin.status).toBe(403);
    }
    expect((await send("someone@example.test")).status).toBe(200);
  } finally { await relay.stop(); }
});

const sendPath = "/api/auth/email-otp/send-verification-otp";
const signInPath = "/api/auth/sign-in/email-otp";
const invalid = { code: "INVALID_OTP", message: "Invalid OTP" };

function testerCode(): string {
  let code: string;
  do { code = randomEmailOtp(); } while (!isPrivateStagingOtp(code));
  return code;
}

test("staging tester configuration deduplicates exact mailboxes and rejects malformed secrets", () => {
  const code = testerCode();
  const cfg = stagingOtpConfig(` tester@example.test,TESTER@example.test,${stagingEmails[0]} `, code);
  expect([...cfg.emails]).toEqual(["tester@example.test"]);
  expect(cfg.code === code).toBe(true);
  expect(stagingOtpConfig().code).toBeUndefined();
  expect(() => stagingOtpConfig("tester@example.test")).toThrow("requires a private staging tester OTP file");
  expect(() => stagingOtpConfig(stagingEmails.join(","))).toThrow("requires a private staging tester OTP file");
  for (const weak of [stagingOtp, "0".repeat(6), "23".repeat(3), "356".repeat(2), "112233", "123456", "654321", "890123"]) {
    expect(() => stagingOtpConfig("tester@example.test", weak)).toThrow("without repeated or sequential patterns");
  }
  for (const list of ["*@example.test", "@example.test", "tester@example.test,", "name <tester@example.test>"]) {
    expect(() => stagingOtpConfig(list)).toThrow("exact staging tester email addresses");
  }
  expect(() => stagingOtpConfig(undefined, "")).toThrow("six-digit");
  expect(() => stagingOtpConfig(undefined, undefined, JSON.stringify({
    "other@example.test": { code: randomEmailOtp(), expiresAt: Date.now() + 1000 },
  }))).toThrow("Invalid staging tester claims file");
});

async function checkTesterClaims(databaseUrl?: string) {
  const auth = testAccountAuth("open");
  const { sendEmail: _unused, ...accountAuth } = auth.options;
  const tester = "tester+one@example.test";
  const expired = "expired@example.test";
  const unprovisioned = "unprovisioned@example.test";
  const fixedCode = testerCode();
  const claim = randomEmailOtp(fixedCode);
  let expiredCode = randomEmailOtp(fixedCode);
  while (expiredCode === claim) expiredCode = randomEmailOtp(fixedCode);
  let clockMs = Date.now();
  const cfg = stagingOtpConfig([tester, expired, unprovisioned].join(","), fixedCode, JSON.stringify({
    [tester]: { code: claim, expiresAt: clockMs + 300_000 },
    [expired]: { code: expiredCode, expiresAt: clockMs - 1 },
  }));
  const options = { dbPath: ":memory:", hostname: "127.0.0.1", pairIpHeader: "x-fixture-ip", now: () => clockMs,
    accountAuth: { ...accountAuth, rateLimit: true, stagingFixedOtp: true, testerOtp: cfg } };
  const relay = databaseUrl ? await startPostgresAccount(options, databaseUrl, () => {}) : startRelay(options);
  try {
    await relay.ready;
    let ip = 0;
    const request = (path: string, body?: object, cookie?: string) => webRequests(relay)(path, body, {
      headers: { "x-fixture-ip": `${databaseUrl ? "203.0.113" : "198.51.100"}.${++ip}`, Origin: auth.options.origin, ...(cookie && { cookie }) },
    });
    const send = (email: string) => request(sendPath, { email, type: "sign-in" });
    const signIn = (email: string, otp: string) => request(signInPath, { email, otp });
    for (const address of [expired, unprovisioned, tester.replace("+one", "")]) {
      const unusable = await send(address);
      expect(unusable.status).toBe(200);
      expect(await unusable.json()).toEqual({ success: true });
      const rejected = await signIn(address, fixedCode);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual(invalid);
    }
    const unknown = tester.replace("+one", "");
    for (const type of ["email-verification", "forget-password", "change-email"]) {
      const named = await request(sendPath, { email: tester, type });
      const unlisted = await request(sendPath, { email: unknown, type });
      expect(named.status).toBe(type === "change-email" ? 400 : 200);
      expect(named.status).toBe(unlisted.status);
      expect(await named.json()).toEqual(await unlisted.json());
    }
    const passwordReset = "/api/auth/email-otp/request-password-reset";
    const namedReset = await request(passwordReset, { email: tester });
    const unlistedReset = await request(passwordReset, { email: unknown });
    expect(namedReset.status).toBe(200);
    expect(namedReset.status).toBe(unlistedReset.status);
    expect(await namedReset.json()).toEqual(await unlistedReset.json());
    const response = await send(tester.toUpperCase());
    expect(response.status).toBe(200);
    expect((await response.text()).includes(claim)).toBe(false);
    expect(await (await signIn(tester, fixedCode)).json()).toEqual(invalid);
    const unbound = sessionCookie(await signIn(tester, claim));
    expect(await (await request("/v0/accounts", undefined, unbound)).json()).toBeNull();
    // A web session alone may not bind this address, even after its email is verified.
    const identifier = `bosun:staging-claim:${tester}`;
    if (relay.store instanceof Store) relay.store.db.run('DELETE FROM "verification" WHERE identifier = ?', [identifier]);
    else await relay.store.db.execute(sql`DELETE FROM "verification" WHERE identifier = ${identifier}`);
    const { keys } = createAccount();
    const genesis = genesisEntry(keys, joinRequest(createDevice("client"), keys.account), Date.now());
    const unproved = await request("/v0/accounts", genesis, unbound);
    expect(unproved.status).toBe(403);
    expect(await unproved.json()).toEqual({ error: "tester_claim_required" });
    clockMs += 61_000;
    expect((await send(tester)).ok).toBe(true);
    expect(await (await signIn(tester, fixedCode)).json()).toEqual(invalid);
    const claimed = sessionCookie(await signIn(tester, claim));
    expect((await request("/v0/accounts", genesis, claimed)).status).toBe(201);
    clockMs += 61_000;
    expect((await send(tester)).ok).toBe(true);
    const shared = sessionCookie(await signIn(tester, fixedCode));
    const staleClaim = await signIn(tester, claim);
    expect(staleClaim.status).toBe(400);
    expect(await staleClaim.json()).toEqual(invalid);
    const login = "/v0/account/login-methods";
    for (const endpoint of ["/passkeys/begin", "/passkeys/delete", "/github/unlink"]) {
      const reauth = await request(login + endpoint, endpoint.endsWith("/begin") ? undefined : {}, shared);
      expect(reauth.status).toBe(403);
      expect(await reauth.json()).toEqual({ error: "tester_reauth_unavailable" });
    }
    const rawPasskey = await request("/api/auth/passkey/generate-register-options", undefined, shared);
    expect(rawPasskey.status).toBe(403);
    expect((await rawPasskey.json()).code).toBe("tester_reauth_unavailable");
    for (const otp of [claim, fixedCode]) {
      const reauth = await request(login + "/reauth/email/finish", { account: keys.account, email: tester, otp });
      expect(reauth.status).toBe(400);
      expect(await reauth.json()).toEqual({ error: "tester_reauth_unavailable" });
    }
    expect((await send(stagingEmails[0]!)).ok).toBe(true);
    expect((await signIn(stagingEmails[0]!, fixedCode)).ok).toBe(false);
    sessionCookie(await signIn(stagingEmails[0]!, stagingOtp));
  } finally { await relay.stop(); }
}

test("custom staging testers need a live private claim before they can sign in with the shared OTP", () => checkTesterClaims());

test.skipIf(!testPostgresUrl)("PostgreSQL remembers verified staging tester enrollment", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try { await checkTesterClaims(database.url); }
  finally { await database.close(); }
});

test("an authenticated email change exposes the same responses for named and unlisted destinations", async () => {
  const auth = testAccountAuth("open");
  const named = "hidden-tester@example.test";
  const unlisted = "other-destination@example.test";
  const relay = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1", pairIpHeader: "x-fixture-ip", accountAuth: {
    ...auth.options, rateLimit: true, stagingFixedOtp: true, testerOtp: stagingOtpConfig(named, testerCode()),
  } });
  try {
    await relay.ready;
    let ip = 128;
    const request = (path: string, body?: object, cookie?: string) => webRequests(relay)(path, body, {
      headers: { "x-fixture-ip": `198.51.100.${++ip}`, Origin: auth.options.origin, ...(cookie && { cookie }) },
    });
    const owner = async (email: string) => {
      expect((await request(sendPath, { email, type: "sign-in" })).status).toBe(200);
      const cookie = sessionCookie(await request(signInPath, { email, otp: auth.sent.get(email) }));
      const { keys } = createAccount();
      const genesis = genesisEntry(keys, joinRequest(createDevice("client"), keys.account), Date.now());
      expect((await request("/v0/accounts", genesis, cookie)).status).toBe(201);
      return cookie;
    };
    const first = await owner("email-change-first@example.test");
    const second = await owner("email-change-second@example.test");
    const route = "/v0/account/login-methods/email";
    const namedBegin = await request(route + "/begin", { email: named }, first);
    const unlistedBegin = await request(route + "/begin", { email: unlisted }, second);
    expect(namedBegin.status).toBe(204);
    expect(namedBegin.status).toBe(unlistedBegin.status);
    expect(await namedBegin.text()).toBe(await unlistedBegin.text());
    expect(auth.sent.has(named)).toBe(false);
    expect(auth.sent.has(unlisted)).toBe(true);
    const namedFinish = await request(route + "/finish", { email: named, otp: stagingOtp }, first);
    const unlistedFinish = await request(route + "/finish", { email: unlisted, otp: stagingOtp }, second);
    expect(namedFinish.status).toBe(400);
    expect(namedFinish.status).toBe(unlistedFinish.status);
    expect(await namedFinish.json()).toEqual(await unlistedFinish.json());
  } finally { await relay.stop(); }
});

test("named tester failed-attempt budgets apply across IPs and do not affect the fixture accounts", async () => {
  const auth = testAccountAuth("open");
  const addresses = Array.from({ length: testerTotalAttempts / testerAddressAttempts + 1 }, (_, n) => `budget${n}@example.test`);
  const fixed = testerCode();
  const codes = new Set<string>();
  while (codes.size < addresses.length) codes.add(randomEmailOtp(fixed));
  const claims = Object.fromEntries([...codes].map((code, n) => [addresses[n]!, { code, expiresAt: Date.now() + 60_000 }]));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const relay = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1", pairIpHeader: "x-fixture-ip", accountAuth: {
    ...auth.options, rateLimit: true, stagingFixedOtp: true, testerOtp: stagingOtpConfig(addresses.join(","), fixed, JSON.stringify(claims)),
  } });
  try {
    await relay.ready;
    let ip = 64;
    const request = (path: string, body: object) => webRequests(relay)(path, body, { headers: { "x-fixture-ip": `198.51.100.${++ip}` } });
    const first = addresses[0]!;
    expect((await request(sendPath, { email: first, type: "sign-in" })).status).toBe(200);
    for (const email of addresses.slice(0, -1)) {
      for (let n = 0; n < testerAddressAttempts; n++) {
        const response = await request(signInPath, { email, otp: stagingOtp });
        expect(await response.json()).toEqual(invalid);
      }
      if (email === first) expect(await (await request(signInPath, { email: first, otp: claims[first]!.code })).json()).toEqual(invalid);
    }
    const final = addresses.at(-1)!;
    expect((await request(sendPath, { email: final, type: "sign-in" })).status).toBe(200);
    expect(await (await request(signInPath, { email: final, otp: claims[final]!.code })).json()).toEqual(invalid);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)).scope)).toEqual(["address", "global"]);
    expect(warn.mock.calls.every(([line]) => !String(line).includes("@") && !String(line).includes(fixed))).toBe(true);
    const fixture = stagingEmails[0]!;
    expect((await request(sendPath, { email: fixture, type: "sign-in" })).status).toBe(200);
    sessionCookie(await request(signInPath, { email: fixture, otp: stagingOtp }));
  } finally { warn.mockRestore(); await relay.stop(); }
});

test("mixed staging routes real OTPs and preserves fixture isolation, expiry, and attempts", async () => {
  const auth = testAccountAuth("open");
  const relay = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1", accountAuth: { ...auth.options, stagingFixedOtp: true } });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const health = await request("/health");
    expect(health.headers.get(stagingOtpHeader)).toBe("1");
    expect(health.headers.get(stagingEmailHeader)).toBe("resend");
    const send = (email: string) => request(sendPath, { email, type: "sign-in" });
    const signIn = (email: string, otp: string) => request(signInPath, { email, otp });
    const issue = async (email: string) => {
      expect((await send(email)).ok).toBeTrue();
      const code = auth.sent.get(email);
      expect(typeof code === "string" && /^\d{6}$/.test(code) && code !== stagingOtp).toBeTrue();
      return code!;
    };
    const fixture = stagingEmails[0]!;
    expect((await send(fixture.toUpperCase())).ok).toBeTrue();
    expect(auth.sent.has(fixture)).toBeFalse();
    expect((await signIn(fixture, stagingOtp)).ok).toBeTrue();

    const tester = "tester@example.test";
    const first = await issue(tester);
    const second = await issue(tester);
    expect((await signIn(tester, stagingOtp)).ok).toBeFalse();
    if (first !== second) expect((await signIn(tester, first)).ok).toBeFalse();
    expect((await signIn(tester, second)).ok).toBeTrue();
    expect((await signIn(tester, second)).ok).toBeFalse();

    // A similarly named mailbox must use real delivery and the same verification limits.
    const similar = "test4@bosun.test";
    const limited = await issue(similar);
    for (let attempt = 0; attempt < 3; attempt++) expect((await signIn(similar, stagingOtp)).ok).toBeFalse();
    expect((await signIn(similar, limited)).ok).toBeFalse();

    const expired = await issue("expired@example.test");
    const persisted = relay.store.db.query<{ value: string; expiresAt: string }, []>(
      'SELECT value, "expiresAt" FROM "verification" ORDER BY rowid DESC LIMIT 1',
    ).get()!;
    expect(!persisted.value.includes(expired)).toBeTrue();
    expect(new Date(persisted.expiresAt).getTime() - Date.now()).toBeWithin(285_000, 301_000);
    relay.store.db.run('UPDATE "verification" SET "expiresAt" = ?', [new Date(Date.now() - 2_000).toISOString()]);
    expect((await signIn("expired@example.test", expired)).ok).toBeFalse();
  } finally { await relay.stop(); }
});

test("OTP sends are limited per recipient cooldown and trusted peer IP", async () => {
  const auth = testAccountAuth("open");
  const relay = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1", pairIpHeader: "x-fixture-ip",
    accountAuth: { ...auth.options, stagingFixedOtp: true, rateLimit: true } });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const send = (email: string, ip: string) => request(sendPath, { email, type: "sign-in" }, { headers: { "x-fixture-ip": ip } });
    // Per-recipient 60s cooldown blocks immediate resend even from another IP and with different casing.
    expect((await send("one@example.test", "192.0.2.1")).ok).toBeTrue();
    const cooled = await send("ONE@example.test", "192.0.2.4");
    expect(cooled.status).toBe(429);
    expect(Number(cooled.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    // Trusted peer IP limit still caps bursts across distinct recipients.
    for (let index = 0; index < 3; index++) {
      expect((await send(`peer-${index}@example.test`, "192.0.2.10")).ok).toBeTrue();
    }
    expect((await send("other@example.test", "192.0.2.10")).status).toBe(429);
    expect(auth.sent.has("other@example.test")).toBeFalse();
  } finally { await relay.stop(); }
});

test("a provider failure keeps the send response generic and hides provider details and the OTP", async () => {
  const auth = testAccountAuth("open");
  const failingSender = mock(async ({ otp }: { otp: string }) => { throw new Error(`synthetic-provider-detail ${otp}`); });
  const relay = startRelay({ dbPath: ":memory:", hostname: "127.0.0.1", accountAuth: {
    ...auth.options, stagingFixedOtp: true,
    sendEmail: failingSender,
  } });
  try {
    await relay.ready;
    const response = await webRequests(relay)(sendPath, { email: "recipient@example.test", type: "sign-in" });
    // Delivery failure surfaces generic 503 (never locking cooldown) while hiding provider details & OTP.
    expect(response.status).toBe(503);
    expect(failingSender).toHaveBeenCalledTimes(1);
    const body = await response.text();
    expect(body.includes("synthetic-provider-detail")).toBeFalse();
    expect(body).not.toMatch(/\b\d{6}\b/);
  } finally { await relay.stop(); }
});
