import { expect, test } from "bun:test";
import { testCluster, testPrefix, testRedisUrl } from "../../../packages/cluster/src/test-redis.ts";
import { emailSignIn, sessionCookie, testAccountAuth, webRequests } from "./access-fixture.ts";
import { addLoads, LOAD_SECONDS, LoadMeter, serverLoad, type Load } from "./load.ts";
import { startRelay } from "./server.ts";

test("the meter has each whole second and forgets old ones", () => {
  let now = 1_000_000;
  const meter = new LoadMeter(() => now);
  meter.count("http"); meter.count("http"); meter.count("messages");
  // The second that is still running is not a full count.
  expect(meter.read()).toEqual({ from: 1000, http: [], messages: [] });
  now += 2000;
  meter.count("http");
  now += 1000;
  expect(meter.read()).toEqual({ from: 1000, http: [2, 0, 1], messages: [1, 0, 0] });
  // The same place in the ring, one round later.
  now = (1000 + LOAD_SECONDS + 1) * 1000;
  meter.count("messages");
  now += 1000;
  const later = meter.read();
  expect(later.from).toBe(1002);
  expect(later.http).toHaveLength(LOAD_SECONDS);
  expect([later.http[0], later.http.slice(1).some(Boolean)]).toEqual([1, false]);
  expect(later.messages.at(-1)).toBe(1);
});

test("replicas that started at different times add up by second", () => {
  const load = { connections: 2, authenticated: 1 };
  expect(addLoads([{ from: 10, http: [1, 2, 3, 4], messages: [0, 0, 0, 5], ...load }, { from: 12, http: [10, 20], messages: [1, 1], ...load }], 13))
    .toEqual({ from: 10, http: [1, 2, 13], messages: [0, 0, 1], replicas: 2, connections: 4, authenticated: 2 });
});

test("only the admin reads the load, and reading it does not count", async () => {
  const auth = testAccountAuth();
  const relay = startRelay({ dbPath: ":memory:", accountAuth: auth.options });
  try {
    await relay.ready;
    const request = webRequests(relay);
    const admin = sessionCookie(await emailSignIn(request, auth.sent, "admin@example.test"));
    await request("/admin/invite", undefined, { method: "POST", headers: { cookie: admin, Origin: auth.options.origin }, body: new URLSearchParams({ email: "b@example.test" }), redirect: "manual" });
    const member = sessionCookie(await emailSignIn(request, auth.sent, "b@example.test"));
    expect((await request("/admin/load")).status).toBe(401);
    expect((await request("/admin/load", undefined, { headers: { cookie: member } })).status).toBe(403);
    const read = async () => await (await request("/admin/load", undefined, { headers: { cookie: admin } })).json() as Load;
    await Bun.sleep(1100);
    const total = (load: Load) => load.http.reduce((sum, count) => sum + count, 0);
    const first = await read();
    expect(total(first)).toBeGreaterThanOrEqual(5);
    expect(first).toMatchObject({ replicas: 1, connections: 0, authenticated: 0 });
    await Bun.sleep(1100);
    expect(total(await read())).toBe(total(first));
    const socket = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
    await new Promise(resolve => { socket.onopen = resolve; });
    expect((await read()).connections).toBe(1);
    socket.send("{}");
    await Bun.sleep(1100);
    expect((await read()).messages.reduce((sum, count) => sum + count, 0)).toBe(1);
    socket.close();
  } finally { await relay.stop(); }
});

test.skipIf(!testRedisUrl)("one replica tells the load of all", async () => {
  const prefix = testPrefix();
  const clusters = await Promise.all([testCluster({ prefix }), testCluster({ prefix })]);
  const meters = clusters.map(() => new LoadMeter());
  const loads = clusters.map((cluster, index) => serverLoad(meters[index]!, () => ({ connections: 1, authenticated: 1 }), cluster));
  try {
    for (const meter of meters) meter.count("messages");
    await Bun.sleep(5500);
    const load = await loads[0]!.read();
    expect(load).toMatchObject({ replicas: 2, connections: 2, authenticated: 2 });
    expect(load.messages.reduce((sum, count) => sum + count, 0)).toBe(2);
  } finally {
    for (const load of loads) load.stop();
    await Promise.all(clusters.map(cluster => cluster.close()));
  }
}, 15_000);
