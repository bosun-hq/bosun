import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { connectCluster, type Cluster } from "@bosun/cluster";
import { tcpProxy, testPrefix, testRedisUrl } from "../../../packages/cluster/src/test-redis.ts";
import { sha256 } from "@bosun/crypto";
import { DeviceList, deviceIdOf } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { drizzle } from "drizzle-orm/bun-sql";
import { relayAccounts, type AccountOptions } from "./accounts.ts";
import { DeviceHttpAuthNonceCache } from "./better-upload.ts";
import { localJoinAnnouncements, sharedJoinAnnouncements, type JoinAnnouncement } from "./join-announcements.ts";
import { machineSignIn } from "./machine-sign-in.ts";
import { sharedNativeOAuthStates } from "./native-oauth-state.ts";
import { pgAccountDb } from "./pg-account-db.ts";
import { PgStore } from "./pg-store.ts";
import { createPostgres, migratePostgres } from "./postgres.ts";
import { RecoveryRateLimits } from "./recovery-admission.ts";
import { SharedPairings } from "./shared-pair.ts";
import { SharedBudget, StateCipher } from "./shared-state.ts";
import { testPostgresDatabase, testPostgresUrl } from "./test-postgres.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });

async function join(prefix: string, peer?: (from: string, body: string) => void, url = testRedisUrl!): Promise<Cluster> {
  const cluster = await connectCluster({
    url, prefix, handler: { event() {}, resync() {} }, memberTtlMs: 1500, heartbeatMs: 200, ...(peer && { peer }),
  });
  cleanup.push(() => cluster.close());
  return cluster;
}
async function pairOfClusters() {
  const prefix = testPrefix();
  return [await join(prefix), await join(prefix)] as const;
}
async function until(check: () => boolean, ms = 10_000) {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(5);
  }
}
const machine = deviceIdOf(new Uint8Array(32).fill(7));

test("sealed state opens only with its key, purpose and context", () => {
  const cipher = new StateCipher("a".repeat(32), "test");
  const sealed = cipher.seal({ cookie: "session" }, "state");
  expect(sealed).not.toContain("session");
  expect(cipher.open<{ cookie: string }>(sealed, "state")).toEqual({ cookie: "session" });
  expect(() => cipher.open(sealed, "other")).toThrow();
  expect(() => new StateCipher("b".repeat(32), "test").open(sealed, "state")).toThrow();
  expect(() => new StateCipher("a".repeat(32), "else").open(sealed, "state")).toThrow();
});

const rv = () => b64u(crypto.getRandomValues(new Uint8Array(16)));
const notice = (device = machine): JoinAnnouncement =>
  ({ v: 0, t: "join_announce", rv: rv(), device, role: "machine", expiresAt: Date.now() + 60_000 });

async function announcementRules(first: ReturnType<typeof localJoinAnnouncements>, second: typeof first, ended: Set<string>) {
  const notices = Array.from({ length: 4 }, () => notice());
  for (const item of notices) await first.enqueue("a", item);
  expect(await second.live("a")).toEqual(notices.slice(1));
  await second.dropByRv(notices[1]!.rv);
  await second.dropByRv(notices[0]!.rv);
  expect(await first.live("a")).toEqual(notices.slice(2));
  await second.enqueue("a", notices[2]!);
  expect(await first.live("a")).toEqual([notices[3]!, notices[2]!]);
  ended.add(notices[3]!.rv);
  expect(await second.live("a")).toEqual([notices[2]!]);
  await first.enqueue("a", notices[3]!);
  await first.enqueue("a", { ...notice(), expiresAt: Date.now() - 1 });
  expect(await second.live("a")).toEqual([notices[2]!]);
  await second.enqueue("b", notices[0]!);
  await second.clear("a");
  await first.sweep();
  expect(await first.live("a")).toEqual([]);
  expect(await first.live("b")).toEqual([notices[0]!]);
}

test("join announcements in one process", async () => {
  const ended = new Set<string>();
  const local = localJoinAnnouncements(Date.now, room => ended.has(room) ? "expired" : undefined);
  await announcementRules(local, local, ended);
});

describe.skipIf(!testRedisUrl)("state shared through Redis", () => {
  test("join announcements", async () => {
    const [a, b] = await pairOfClusters();
    const ended = new Set<string>();
    const status = async (room: string) => ended.has(room) ? "expired" : undefined;
    await announcementRules(sharedJoinAnnouncements(a, Date.now, status), sharedJoinAnnouncements(b, Date.now, status), ended);
  });

  test("budgets count the requests of all replicas", async () => {
    const clusters = await pairOfClusters();
    const budgets = clusters.map(cluster => new SharedBudget(cluster, "x", { perSecond: 0.01, burst: 8 }, { perSecond: 0.01, burst: 5 }));
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => budgets[i % 2]!.take("one")));
    expect(results.filter(Boolean)).toHaveLength(5);
    const others = await Promise.all(Array.from({ length: 6 }, (_, i) => budgets[i % 2]!.take(`other-${i}`)));
    expect(others.filter(Boolean)).toHaveLength(3); // The service bucket is empty.
  });

  test("a nonce is accepted once", async () => {
    const [a, b] = await pairOfClusters();
    const caches = [a, b].map(cluster => new DeviceHttpAuthNonceCache(undefined, undefined, cluster));
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => caches[i % 2]!.claim("n", Date.now())));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await caches[0]!.claim("m", Date.now())).toBe(true);
  });

  test("recovery limits", async () => {
    const limits = (await pairOfClusters()).map(cluster => new RecoveryRateLimits(Date.now, cluster));
    for (let i = 0; i < 6; i++) expect(await limits[i % 2]!.take("rotate", "account", "a")).toBeUndefined();
    const retry = await limits[0]!.take("rotate", "account", "a");
    expect(retry).toBeGreaterThan(Date.now() + 50_000);
    expect(await limits[1]!.check("rotate", "account", "a")).toBeGreaterThan(Date.now() + 50_000);
    expect(await limits[1]!.check("rotate", "account", "b")).toBeUndefined();
  });

  test("machine sign-in starts, is approved, polled and used on different replicas", async () => {
    const [a, b] = (await pairOfClusters()).map(cluster => machineSignIn(Date.now, cluster)) as [ReturnType<typeof machineSignIn>, ReturnType<typeof machineSignIn>];
    const started = await a.start(machine, "ip");
    if (started.error) throw new Error(started.error);
    expect(await b.poll(started.poll)).toEqual({ pending: true });
    expect(await a.poll(started.poll)).toEqual({ error: "rate_limit", status: 429 });
    expect(await b.approve("0000000000", "acc", "user")).toBe("invalid");
    expect(await Promise.all([a, b].map(side => side.approve(started.userCode.toLowerCase(), "acc", "user"))))
      .toSatisfy((results: unknown[]) => results.filter(result => result === undefined).length === 1);
    await Bun.sleep(2050);
    const polls = await Promise.all(Array.from({ length: 6 }, (_, i) => [a, b][i % 2]!.poll(started.poll)));
    const issued = polls.flatMap(result => "session" in result ? [result] : []);
    expect(issued).toHaveLength(1);
    const token = issued[0]!.session;
    expect(await b.session(token)).toEqual({ account: "acc", user: "user", device: machine });
    expect((await Promise.all([a.reserve(token), b.reserve(token)])).sort()).toEqual(["in_flight", "ok"]);
    for (let attempt = 1; attempt < 5; attempt++) {
      await b.release(token);
      expect(await a.reserve(token)).toBe("ok");
    }
    await b.release(token);
    expect(await a.reserve(token)).toBe("invalid");
    const direct = await a.issueDirect("acc", "user", machine, "ip");
    if (direct.error) throw new Error(direct.error);
    expect(await b.consume(direct.session)).toBe(true);
    expect(await a.session(direct.session)).toBeUndefined();
  });

  test("machine sign-in counts one address across replicas", async () => {
    const sides = (await pairOfClusters()).map(cluster => machineSignIn(Date.now, cluster));
    const results = await Promise.all(Array.from({ length: 14 }, (_, i) =>
      i % 3 ? sides[i % 2]!.start(machine, "ip") : sides[i % 2]!.issueDirect("a", "u", machine, "ip")));
    expect(results.filter(result => !result.error)).toHaveLength(10);
    expect((await sides[0]!.start(machine, "other")).error).toBeUndefined();
  });

  test("a finished native sign-in is handed out once, and Redis holds no session", async () => {
    const prefix = testPrefix();
    const a = await join(prefix), b = await join(prefix);
    const [one, two] = [a, b].map(cluster => sharedNativeOAuthStates(cluster, "s".repeat(32))) as [ReturnType<typeof sharedNativeOAuthStates>, ReturnType<typeof sharedNativeOAuthStates>];
    const session = { code: "the-code", codeOnly: true, userId: "u", email: "person@example.com", cookie: "better-auth.session_token=secret" };
    expect(await two.poll("state")).toEqual({ status: "pending" });
    await one.finish("state", session);
    for (const key of await a.link.call<string[]>("KEYS", `${prefix}oauth*`)) {
      const stored = key + JSON.stringify(await a.link.call("HGETALL", key));
      for (const secret of ["the-code", "secret", "person"]) expect(stored).not.toContain(secret);
    }
    expect(await two.poll("state")).toEqual({ status: "pending" });
    expect(await two.exchange("state", "wrong")).toBeUndefined();
    const taken = await Promise.all(Array.from({ length: 8 }, (_, i) => [one, two][i % 2]!.exchange("state", "the-code")));
    expect(taken.filter(Boolean)).toEqual([session]);
    await one.finish("asked", { ...session, codeOnly: false });
    const polled = await Promise.all(Array.from({ length: 8 }, (_, i) => [one, two][i % 2]!.poll("asked")));
    expect(polled.filter(result => result.status === "ok")).toHaveLength(1);
    await one.fail("failed", "access_denied");
    expect(await two.exchange("failed", "")).toBeUndefined();
    expect(await two.poll("failed")).toEqual({ status: "error", error: "access_denied" });
  });
});

describe.skipIf(!testRedisUrl || !testPostgresUrl)("two account services", () => {
  let database: Awaited<ReturnType<typeof testPostgresDatabase>>;
  let store: PgStore;
  beforeAll(async () => {
    database = await testPostgresDatabase(testPostgresUrl!);
    const client = createPostgres(database.url);
    await migratePostgres(client);
    store = new PgStore(drizzle(client), () => client.close());
  });
  afterAll(async () => { await store.close(); await database.close(); });

  interface FakeSocket { data: { ip: string }; got: Record<string, unknown>[]; closed?: [number, string] }

  async function pairings(prefix = testPrefix(), url?: string) {
    let host: SharedPairings<FakeSocket> | undefined;
    const ended: string[] = [];
    const cluster = await join(prefix, (from, body) => host!.receive(from, body), url);
    const push = (socket: FakeSocket, value: unknown) => { if (!socket.closed) socket.got.push(value as Record<string, unknown>); };
    host = new SharedPairings<FakeSocket>(cluster, store, Date.now, 32, 5000, {
      send: push,
      forward: (socket, raw) => push(socket, JSON.parse(raw)),
      close(socket, code, reason) { if (socket.closed) return; socket.closed = [code, reason]; host!.disconnect(socket); },
      ended: room => ended.push(room),
    });
    const connect = (ip: string = crypto.randomUUID()) => {
      const socket: FakeSocket = { data: { ip }, got: [] };
      if (!host.admit(socket)) throw new Error("not admitted");
      const timer = setInterval(() => { if (!socket.closed) host.expire(socket); }, 200);
      cleanup.push(() => clearInterval(timer));
      return socket;
    };
    const say = (socket: FakeSocket, message: Record<string, unknown>) => {
      const value = { v: 0, ...message };
      return host.message(socket, value, JSON.stringify(value));
    };
    return { cluster, host, ended, connect, say };
  }
  const data = (text: string) => b64u(new TextEncoder().encode(text));

  test("a room joins sockets on two replicas, keeps order and ends on both", async () => {
    const prefix = testPrefix();
    const a = await pairings(prefix), b = await pairings(prefix);
    const room = rv(), opener = a.connect(), joiner = b.connect();
    expect(await b.host.announcementStatus(room, Date.now() + 1000)).toBe("expired");
    await b.say(joiner, { t: "pair_join", rv: room });
    expect(joiner.got.pop()).toMatchObject({ t: "rejected", code: "rv_not_found" });
    await a.say(opener, { t: "pair_open", rv: room, proto: 1 });
    expect(opener.got[0]).toMatchObject({ t: "pair_opened", rv: room });
    expect(await b.host.announcementStatus(room, Date.now() + 1000)).toBeUndefined();
    await a.say(opener, { t: "pair_msg", rv: room, data: data("early") });
    expect(opener.got.pop()).toMatchObject({ code: "rv_not_connected" });
    await b.say(joiner, { t: "pair_join", rv: room, proto: 1 });
    void b.say(joiner, { t: "pair_msg", rv: room, data: data("j0") });
    await until(() => opener.got.length === 3);
    expect(opener.got.slice(1)).toEqual([{ v: 0, t: "pair_peer", rv: room, proto: 1 }, { v: 0, t: "pair_msg", rv: room, data: data("j0") }]);
    expect(await a.host.announcementStatus(room, Date.now() + 1000)).toBe("rv_busy");
    const third = a.connect();
    await a.say(third, { t: "pair_join", rv: room });
    expect(third.got).toMatchObject([{ code: "rv_busy" }]);
    for (let i = 0; i < 17; i++) void a.say(opener, { t: "pair_msg", rv: room, data: data(`o${i}`) });
    a.host.disconnect(opener); // Closed right after the last frame.
    await until(() => !!joiner.closed);
    expect(joiner.got.slice(1).map(message => message.data)).toEqual(Array.from({ length: 16 }, (_, i) => data(`o${i}`)));
    expect(opener.got.at(-1)).toMatchObject({ code: "message_limit" });
    expect(joiner.closed).toEqual([1000, "pair ended"]);
    expect([a.ended, b.ended]).toEqual([[room], [room]]);
    const late = b.connect();
    await b.say(late, { t: "pair_open", rv: room });
    expect(late.got).toMatchObject([{ code: "rv_busy" }]);
  });

  test("one of several concurrent openers and joiners wins", async () => {
    const prefix = testPrefix();
    const sides = [await pairings(prefix), await pairings(prefix)];
    const room = rv();
    const openers = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const side = sides[i % 2]!, socket = side.connect();
      await side.say(socket, { t: "pair_open", rv: room });
      return socket;
    }));
    expect(openers.filter(socket => socket.got[0]!.t === "pair_opened")).toHaveLength(1);
    const joiners = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const side = sides[i % 2]!, socket = side.connect();
      await side.say(socket, { t: "pair_join", rv: room });
      return socket;
    }));
    expect(joiners.filter(socket => socket.got[0]!.t === "pair_peer")).toHaveLength(1);
    expect(joiners.filter(socket => socket.got[0]!.code === "rv_busy")).toHaveLength(5);
  });

  test("attempts and sockets of one address count on all replicas", async () => {
    const prefix = testPrefix();
    const sides = [await pairings(prefix), await pairings(prefix)];
    const codes = [];
    const sockets = [sides[0]!.connect("ip"), sides[1]!.connect("ip")];
    for (let i = 0; i < 11; i++) {
      const socket = sockets[i % 2]!;
      await sides[i % 2]!.say(socket, { t: "pair_join", rv: rv() });
      codes.push(socket.got.at(-1)!.code);
    }
    expect(codes).toEqual([...Array(10).fill("rv_not_found"), "rate_limit"]);
    const more = Array.from({ length: 9 }, (_, i) => sides[i % 2]!.connect("ip"));
    await until(() => more.some(socket => socket.closed));
    await Bun.sleep(50);
    expect(more.flatMap(socket => socket.closed ? [socket.closed] : [])).toEqual([[1013, "pair connection limit"]]);
  });

  test("a dead replica or a lost room ends the other side", async () => {
    const prefix = testPrefix();
    const a = await pairings(prefix), b = await pairings(prefix);
    async function connected() {
      const room = rv(), opener = a.connect(), joiner = b.connect();
      await a.say(opener, { t: "pair_open", rv: room });
      await b.say(joiner, { t: "pair_join", rv: room });
      await until(() => opener.got.length === 2);
      return { room, opener, joiner };
    }
    const lost = await connected();
    await a.cluster.link.call("DEL", a.cluster.link.key("room", lost.room));
    await until(() => !!lost.opener.closed && !!lost.joiner.closed);
    const left = await connected();
    await b.cluster.close();
    await until(() => !!left.opener.closed);
    expect(left.opener.closed).toEqual([1000, "pair ended"]);
  }, 30_000);

  test("without Redis a pair socket is closed for a retry", async () => {
    const proxy = await tcpProxy();
    cleanup.push(() => proxy.close());
    const a = await pairings(testPrefix(), proxy.url);
    const socket = a.connect();
    await a.say(socket, { t: "pair_join", rv: rv() });
    proxy.cut();
    await a.say(socket, { t: "pair_join", rv: rv() });
    expect(socket.closed).toEqual([1013, "pairing unavailable"]);
  });

  async function accountServices(extra: Partial<AccountOptions> = {}, urls: (string | undefined)[] = [undefined, undefined]) {
    const prefix = testPrefix();
    const sent = new Map<string, string>();
    const options: AccountOptions = {
      origin: "http://127.0.0.1", secret: "shared-secret-shared-secret-shared", registration: "open",
      async sendEmail({ email, otp }) { sent.set(email, otp); }, ...extra,
    };
    return { sent, sides: await Promise.all(urls.map(async url => {
      const cluster = await join(prefix, undefined, url);
      const service = relayAccounts(store, options, {
        cluster, now: Date.now, load: () => { throw new Error("unexpected load lookup"); }, disable() {}, sponsorOnline: () => false, announce: () => undefined,
        async listOf(account) {
          const list = new DeviceList(account);
          for (const row of await store.devEntries(account)) list.append(JSON.parse(row.envelope));
          return list;
        },
        withAccount: (account, fn) => cluster.actors.run(account, fn),
      });
      await service.ready;
      return (path: string, init: { body?: unknown; headers?: Record<string, string>; ip?: string } = {}) => service.fetch(
        new Request("http://127.0.0.1" + path, {
          ...(init.body !== undefined && { method: "POST", body: JSON.stringify(init.body) }),
          headers: { Origin: "http://127.0.0.1", "Content-Type": "application/json", ...init.headers },
        }), path.split("?")[0]!, init.ip ?? "10.0.0.1");
    })) };
  }
  const cookies = (response: Response) => response.headers.getSetCookie().map(cookie => cookie.split(";")[0]).join("; ");
  const address = () => `${crypto.randomUUID()}@example.com`;
  type Side = Awaited<ReturnType<typeof accountServices>>["sides"][number];
  async function signIn(a: Side, b: Side, sent: Map<string, string>, email = address()) {
    expect((await a("/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" } })).status).toBe(200);
    const response = await b("/api/auth/sign-in/email-otp", { body: { email, otp: sent.get(email) } });
    expect(response.status).toBe(200);
    return cookies(response);
  }

  test("a code from one replica signs in on the other once, and the session works on both", async () => {
    const { sent, sides: [a, b] } = await accountServices() as { sent: Map<string, string>; sides: [Side, Side] };
    const email = address();
    const cookie = await signIn(a, b, sent, email);
    for (const side of [a, b]) {
      const response = await side("/v0/accounts", { headers: { Cookie: cookie } });
      expect([response.status, await response.json()]).toEqual([200, null]);
    }
    expect((await a("/api/auth/sign-in/email-otp", { body: { email, otp: sent.get(email) } })).status).toBe(400);
    const again = await b("/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" } });
    expect(again.status).toBe(429);
    expect(await again.json()).toMatchObject({ code: "OTP_COOLDOWN" });
  });

  test("concurrent requests for a code send one email", async () => {
    let mails = 0;
    const { sides } = await accountServices({ async sendEmail() { mails++; await Bun.sleep(50); } });
    const email = address();
    const statuses = await Promise.all(Array.from({ length: 6 }, async (_, i) =>
      (await sides[i % 2]!("/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" }, ip: `10.0.1.${i}` })).status));
    expect(statuses.sort()).toEqual([200, 429, 429, 429, 429, 429]);
    expect(mails).toBe(1);
  });

  test("a failed email does not start the cooldown on any replica", async () => {
    const { sides } = await accountServices({ async sendEmail() { throw new Error("down"); } });
    const email = address();
    for (const [i, side] of [...sides, ...sides].entries()) {
      const { status } = await side("/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" }, ip: `10.0.2.${i}` });
      // The fourth code for one address within a minute is refused.
      expect(status).toBe(i < 3 ? 503 : 429);
    }
  });

  test("a vault write is refused when another replica changed the slot after it was read", async () => {
    const db = pgAccountDb(store.db, "open");
    const account = `acc_${"a".repeat(26)}`;
    expect(await db.putVault(account, "s", 0, "one", 1, undefined)).toBe(true);
    expect((await Promise.all(["two", "three"].map(next => db.putVault(account, "s", 0, next, 2, "one")))).sort()).toEqual([false, true]);
    expect(await db.putVault(account, "s", 0, "four", 3, undefined)).toBe(false);
  });

  test("Better Auth's own limit counts requests on all replicas", async () => {
    const { sides } = await accountServices();
    const statuses = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await sides[i % 2]!("/api/auth/sign-in/email-otp", { body: { email: address(), otp: "000000" }, ip: "10.0.3.1" })).status);
    }
    expect(statuses).toEqual([400, 400, 400, 429, 429]);
  });

  const github = { clientId: "id", clientSecret: "secret" };
  test("a provider callback and the native steps each run on another replica", async () => {
    const { sides: [a, b] } = await accountServices({ github }) as { sent: Map<string, string>; sides: [Side, Side] };
    const email = address();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/login/oauth/access_token")) return Response.json({ access_token: "t", token_type: "bearer", scope: "user:email" });
      if (url.endsWith("/user/emails")) return Response.json([{ email, primary: true, verified: true }]);
      if (url.endsWith("api.github.com/user")) return Response.json({ id: 7, login: "p", name: "P", email });
      return real(input, init);
    }) as typeof fetch;
    cleanup.push(() => { globalThis.fetch = real; });
    const pollSecret = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const state = b64u(sha256(new TextEncoder().encode("bosun/oauth-state/v1"), Buffer.from(pollSecret, "base64url")));
    const started = await a(`/v0/auth/oauth/start?provider=github&state=${state}&return=app`);
    expect(started.status).toBe(302);
    const providerState = new URL(started.headers.get("Location")!).searchParams.get("state");
    const callback = await b(`/api/auth/callback/github?code=c&state=${providerState}`, { headers: { Cookie: cookies(started) } });
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toContain("/v0/auth/oauth/complete");
    const complete = await a(callback.headers.get("Location")!.replace("http://127.0.0.1", ""), {
      headers: { Cookie: `${cookies(started)}; ${cookies(callback)}` },
    });
    expect(complete.status).toBe(303);
    const code = new URL(complete.headers.get("Location")!).searchParams.get("code");
    expect((await b("/v0/auth/oauth/poll", { body: { pollSecret } })).status).toBe(202);
    const exchanges = await Promise.all(Array.from({ length: 4 }, (_, i) => [a, b][i % 2]!("/v0/auth/oauth/exchange", { body: { code, state, pollSecret } })));
    expect(exchanges.map(response => response.status).sort()).toEqual([200, 400, 400, 400]);
    const cookie = cookies(exchanges.find(response => response.ok)!);
    expect((await a("/v0/accounts", { headers: { Cookie: cookie } })).status).toBe(200);
  });

  test("without Redis requests that need shared state get 503, and work again afterwards", async () => {
    const proxy = await tcpProxy();
    cleanup.push(() => proxy.close());
    const { sent, sides: [side] } = await accountServices({ github }, [proxy.url]) as { sent: Map<string, string>; sides: [Side] };
    proxy.cut();
    const pollSecret = b64u(new Uint8Array(32));
    for (const [path, body] of [
      ["/api/auth/email-otp/send-verification-otp", { email: address(), type: "sign-in" }],
      ["/api/auth/sign-in/email-otp", { email: address(), otp: "000000" }],
      ["/v0/auth/oauth/poll", { pollSecret }],
      ["/v0/machine-sign-in/start", { device: machine }],
      ["/v0/machine-sign-in/email/start", { email: address(), device: machine }],
    ] as const) {
      const response = await side(path, { body });
      expect([path, response.status]).toEqual([path, 503]);
    }
    proxy.heal();
    await Bun.sleep(1500);
    await signIn(side, side, sent);
  }, 20_000);
});
