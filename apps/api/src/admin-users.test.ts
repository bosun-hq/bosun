import { expect, test } from "bun:test";
import { createAccount, createDevice, genesisEntry, joinRequest } from "@bosun/identity";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import type { AdminUsers } from "./admin-page.ts";
import { serveRelay, startRelay } from "./server.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

async function checkUsers(relay: Pick<ReturnType<typeof startRelay>, "ready" | "port" | "stop">, auth: ReturnType<typeof testAccountAuth>) {
  await relay.ready;
  const request = webRequests(relay);
  const before = Date.now();
  const cookie = sessionCookie(await emailSignIn(request, auth.sent, "admin@example.test"));
  const headers = { cookie, Origin: auth.options.origin };
  const form = (path: string, body: Record<string, string>) =>
    request(path, undefined, { method: "POST", headers, body: new URLSearchParams(body), redirect: "manual" });
  const list = async (query = "") => {
    const response = await request("/admin/users" + query, undefined, { headers });
    expect(response.status).toBe(200);
    return await response.json() as AdminUsers;
  };
  const emails = async (query: string) => (await list(query)).users.map(user => user.email);
  for (const email of ["a_b@example.test", "axb@example.test", "waiting@example.test"]) {
    expect((await form("/admin/invite", { email })).status).toBe(303);
  }
  const accounts: string[] = [];
  let withoutAccount = "";
  for (const email of ["a_b@example.test", "axb@example.test"]) {
    const member = sessionCookie(await emailSignIn(request, auth.sent, email));
    if (email === "axb@example.test") { withoutAccount = member; continue; }
    const { keys } = createAccount();
    const genesis = genesisEntry(keys, joinRequest(createDevice("client"), keys.account), 1);
    expect((await request("/v0/accounts", genesis, { headers: { cookie: member } })).status).toBe(201);
    accounts.push(keys.account);
  }

  const all = await list("?sort=email&order=asc");
  expect(all.total).toBe(4);
  expect(all.users.map(({ email, account, admin, status }) => ({ email, account, admin, status }))).toEqual([
    { email: "a_b@example.test", account: accounts[0]!, admin: false, status: "active" },
    { email: "admin@example.test", account: null, admin: true, status: "signed_in" },
    { email: "axb@example.test", account: null, admin: false, status: "signed_in" },
    { email: "waiting@example.test", account: null, admin: false, status: "invited" },
  ]);
  for (const user of all.users) {
    if (user.status === "invited") expect(user.createdAt).toBeNull();
    else expect(Math.abs(user.createdAt! - before)).toBeLessThan(60_000);
  }
  // An invitation has no date, and comes first among the newest.
  expect((await emails(""))[0]).toBe("waiting@example.test");
  expect((await emails("?order=asc")).at(-1)).toBe("waiting@example.test");
  expect(await emails("?sort=email&order=asc&perPage=3&page=2")).toEqual(["waiting@example.test"]);
  // The underscore is a character here, not a pattern.
  expect(await emails("?search=A_B")).toEqual(["a_b@example.test"]);
  expect(await emails("?search=" + accounts[0])).toEqual(["a_b@example.test"]);
  expect(await emails("?status=invited,active&sort=email&order=asc")).toEqual(["a_b@example.test", "waiting@example.test"]);
  expect((await list(`?from=${before - 60_000}&to=${before + 60_000}`)).total).toBe(3);
  expect((await list(`?from=${before + 60_000}`)).total).toBe(0);

  // A ban ends the session of someone without an account too, and refuses the next sign-in until it is lifted.
  for (const email of ["a_b@example.test", "axb@example.test"]) expect((await form("/admin/ban", { email })).status).toBe(303);
  const banned = async () => (await list("?status=banned&sort=email&order=asc")).users.map(({ email, account }) => ({ email, account }));
  expect(await banned()).toEqual([{ email: "a_b@example.test", account: accounts[0]! }, { email: "axb@example.test", account: null }]);
  expect((await request("/admin", undefined, { headers: { cookie: withoutAccount }, redirect: "manual" })).headers.get("Location")).toBe("/admin/sign-in");
  auth.sent.delete("axb@example.test");
  await request("/api/auth/email-otp/send-verification-otp", { email: "axb@example.test", type: "sign-in" });
  expect(auth.sent.has("axb@example.test")).toBeFalse();
  // Twice is the same as once.
  expect((await form("/admin/ban", { email: "axb@example.test" })).status).toBe(303);
  for (const email of ["a_b@example.test", "axb@example.test"]) expect((await form("/admin/unban", { email })).status).toBe(303);
  expect(await banned()).toEqual([]);
  expect((await list("?search=axb")).users[0]).toMatchObject({ account: null, status: "signed_in" });
  expect((await emailSignIn(request, auth.sent, "axb@example.test")).status).toBe(200);
  expect((await form("/admin/ban", { email: "admin@example.test" })).status).toBe(403);
  expect((await form("/admin/ban", { email: "waiting@example.test" })).status).toBe(404);

  expect((await form("/admin/uninvite", { email: "a_b@example.test" })).status).toBe(404);
  expect((await form("/admin/uninvite", { email: "waiting@example.test" })).status).toBe(303);
  expect(await emails("?status=invited")).toEqual([]);

  for (const query of ["?page=0", "?perPage=101", "?status=other", "?sort=admin", "?from=x"]) {
    expect((await request("/admin/users" + query, undefined, { headers })).status).toBe(400);
  }
  expect((await request("/admin/users")).status).toBe(401);
}

test("the admin finds, filters and sorts users and invitations", async () => {
  const auth = testAccountAuth();
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });
  try { await checkUsers(relay, auth); } finally { await relay.stop(); }
});

test.skipIf(!testPostgresUrl)("the same list comes from PostgreSQL", async () => {
  const database = await testPostgresDatabase(testPostgresUrl!);
  try {
    const auth = testAccountAuth();
    const relay = serveRelay({ dbPath: ":memory:", accountAuth: auth.options }, await testPostgresStore(database.url));
    try { await checkUsers(relay, auth); } finally { await relay.stop(); }
  } finally { await database.close(); }
});
