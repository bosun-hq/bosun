import { afterEach, describe, expect, test } from "bun:test";
import type { AccountView, BusEvent } from "./bus.ts";
import { LeaseLostError } from "./actors.ts";
import { parseRedisUrl } from "./url.ts";
import type { Cluster, ClusterOptions } from "./cluster.ts";
import { redisProxy, testCluster, testPrefix, testRedisUrl } from "./test-redis.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });

async function until(check: () => boolean | Promise<boolean>, ms = 8000) {
  const deadline = performance.now() + ms;
  while (!await check()) {
    if (performance.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(5);
  }
}

async function replica(prefix: string, extra: Partial<ClusterOptions> = {}) {
  const events: BusEvent[] = [];
  const resyncs: string[] = [];
  const cluster = await testCluster({
    prefix,
    handler: { event(_account, event) { events.push(event); }, resync(account) { resyncs.push(account); } },
    ...extra,
  });
  cleanup.push(() => cluster.close());
  const bodies = () => events.flatMap(event => event.kind === "message" ? [event.body] : []);
  return { cluster, events, resyncs, bodies };
}

const devices = (view: AccountView | undefined) => [...view!.keys()].sort();

test("the Redis URL is checked without quoting it", () => {
  expect(parseRedisUrl("redis://:secret@cache:6379/2\n")).toBe("redis://:secret@cache:6379/2");
  for (const url of ["http://cache", "cache:6379", "redis://cache/x", "redis://:hidden@cache:1/0/1"]) {
    expect(() => parseRedisUrl(url)).toThrow(/^The Redis URL must be/);
  }
});

describe.skipIf(!testRedisUrl)("cluster on Redis", () => {
  test("every replica sees the events of an account in one order", async () => {
    const prefix = testPrefix();
    const replicas = await Promise.all([replica(prefix), replica(prefix), replica(prefix)]);
    for (const { cluster } of replicas) await cluster.bus.join("a");
    await Promise.all(replicas.map(async ({ cluster }, index) => {
      for (let i = 0; i < 100; i++) await cluster.bus.publish("a", `${index}:${i}`);
    }));
    await until(() => replicas.every(({ bodies }) => bodies().length === 300));
    expect(replicas[1]!.bodies()).toEqual(replicas[0]!.bodies());
    expect(replicas[2]!.bodies()).toEqual(replicas[0]!.bodies());
    expect(replicas.flatMap(({ resyncs }) => resyncs)).toEqual([]);
  });

  test("only joined accounts are followed, and a join starts after earlier events", async () => {
    const prefix = testPrefix();
    const [a, b] = [await replica(prefix), await replica(prefix)];
    await a.cluster.bus.publish("a", "before");
    await b.cluster.bus.join("a");
    await a.cluster.bus.publish("a", "one");
    await until(() => b.bodies().length === 1);
    b.cluster.bus.leave("a");
    await a.cluster.bus.publish("a", "away");
    await b.cluster.bus.join("a");
    await a.cluster.bus.publish("a", "two");
    await until(() => b.bodies().length === 2);
    expect(b.bodies()).toEqual(["one", "two"]);
    expect(a.bodies()).toEqual([]);
  });

  test("a later claim owns the field, and the earlier one can neither change nor remove it", async () => {
    const prefix = testPrefix();
    const [a, b] = [await replica(prefix), await replica(prefix)];
    for (const { cluster } of [a, b]) await cluster.bus.join("a");
    const first = (await a.cluster.bus.claim("a", "phone", '"c1"'))!;
    const second = (await b.cluster.bus.claim("a", "phone", '"c2"'))!;
    expect(second.gen).toBeGreaterThan(first.gen);
    expect(second.previous).toEqual({ instance: a.cluster.instance, gen: first.gen, meta: '"c1"' });
    expect(await a.cluster.bus.update("a", "phone", first.gen, '"stale"')).toBe(false);
    await a.cluster.bus.release("a", "phone", first.gen);
    expect(await a.cluster.bus.restore("a", "phone", first.gen, '"c1"')).toBe(false);
    expect((await a.cluster.bus.read("a")).get("phone")).toEqual({ instance: b.cluster.instance, gen: second.gen, meta: '"c2"' });
    await until(() => a.events.length === 2);
    expect(a.events.map(event => event.kind)).toEqual(["up", "up"]);
  });

  test("the claim limit counts other fields only", async () => {
    const { cluster } = await replica(testPrefix());
    expect(await cluster.bus.claim("a", "one", "1", 1)).toBeDefined();
    expect(await cluster.bus.claim("a", "two", "2", 1)).toBeUndefined();
    expect(await cluster.bus.claim("a", "one", "3", 1)).toBeDefined();
  });

  test("turns of one account never overlap across replicas and see earlier events", async () => {
    const prefix = testPrefix();
    const seen = [new Set<string>(), new Set<string>()];
    const resyncs: string[] = [];
    const replicas = await Promise.all(seen.map(set => replica(prefix, {
      handler: { event(_account, event) { if (event.kind === "message") set.add(event.body); }, resync(account) { resyncs.push(account); } },
    })));
    for (const { cluster } of replicas) await cluster.bus.join("a");
    let active = 0, total = 0;
    const published: string[] = [];
    await Promise.all(Array.from({ length: 200 }, (_, i) => {
      const at = i % 2, { cluster } = replicas[at]!;
      return cluster.actors.run("a", async () => {
        expect(++active).toBe(1);
        // Events of this replica's own turns can still be on their way; those of others cannot.
        for (const body of published) if (Number(body) % 2 !== at) expect(seen[at]!.has(body)).toBe(true);
        await Bun.sleep(0);
        published.push(String(i));
        void cluster.bus.publish("a", String(i));
        total++;
        active--;
      });
    }));
    expect(total).toBe(200);
    expect(resyncs).toEqual([]);
  });

  test("a replica gets its turn soon while others keep the account busy", async () => {
    const prefix = testPrefix();
    const [quiet, ...busy] = await Promise.all([replica(prefix), replica(prefix), replica(prefix)]);
    let running = true;
    const others = busy.map(async ({ cluster }) => {
      while (running) {
        await Promise.all(Array.from({ length: 5 }, () => cluster.actors.run("a", () => Bun.sleep(1))));
        await Bun.sleep(1);
      }
    });
    const waits: number[] = [];
    for (let i = 0; i < 30; i++) {
      const at = performance.now();
      await quiet!.cluster.actors.run("a", () => {});
      waits.push(performance.now() - at);
      await Bun.sleep(2);
    }
    running = false;
    await Promise.all(others);
    // At most one turn of holdMs for each of the others, with room for a slow machine.
    expect(waits.toSorted((a, b) => a - b)[15]!).toBeLessThan(70);
    expect(Math.max(...waits)).toBeLessThan(400);
  });

  test("the lock of a replica that died while it waited passes on", async () => {
    const prefix = testPrefix();
    const proxy = await redisProxy();
    cleanup.push(() => proxy.close());
    const holder = await replica(prefix), dead = await replica(prefix, { url: proxy.url }), next = await replica(prefix);
    const hold = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const turn = holder.cluster.actors.run("a", () => { started.resolve(); return hold.promise; });
    await started.promise;
    const lost = dead.cluster.actors.run("a", () => {});
    lost.catch(() => {});
    await Bun.sleep(50);
    proxy.cut();
    const waiting = next.cluster.actors.run("a", () => performance.now());
    await Bun.sleep(50);
    const at = performance.now();
    hold.resolve();
    await turn;
    expect(await waiting - at).toBeLessThan(1500);
    proxy.heal();
    await lost;
  });

  test("a turn reports its own failure and the next one runs", async () => {
    const { cluster } = await replica(testPrefix());
    await expect(cluster.actors.run("a", () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await cluster.actors.run("a", () => 7)).toBe(7);
  });

  test("a frozen replica loses its lease, is fenced, and causes a resync", async () => {
    const prefix = testPrefix();
    const proxy = await redisProxy();
    cleanup.push(() => proxy.close());
    const actors = { ttlMs: 1500, waitMs: 10_000, holdMs: 25 };
    const a = await replica(prefix, { url: proxy.url, actors });
    const b = await replica(prefix, { actors });
    await b.cluster.bus.join("a");
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const stale = a.cluster.actors.run("a", async () => {
      a.cluster.actors.fence();
      started.resolve();
      await resume.promise;
      a.cluster.actors.fence();
    });
    await started.promise;
    proxy.freeze();
    expect(await b.cluster.actors.run("a", () => "b")).toBe("b");
    resume.resolve();
    await expect(stale).rejects.toBeInstanceOf(LeaseLostError);
    await until(() => !a.cluster.held());
    proxy.heal();
    await until(() => a.cluster.held() && b.resyncs.length > 0);
    expect(await a.cluster.actors.run("a", () => { a.cluster.actors.fence(); return "a"; })).toBe("a");
  }, 20_000);

  test("others remove the registrations of a dead replica and resync its interrupted turns", async () => {
    const prefix = testPrefix();
    const proxy = await redisProxy();
    cleanup.push(() => proxy.close());
    const a = await replica(prefix, { url: proxy.url });
    const b = await replica(prefix), c = await replica(prefix);
    for (const { cluster } of [a, b, c]) await cluster.bus.join("a");
    await a.cluster.bus.claim("a", "phone", '"c1"');
    await b.cluster.bus.claim("a", "desktop", '"c2"');
    const hold = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const turn = a.cluster.actors.run("a", () => { started.resolve(); return hold.promise; });
    await started.promise;
    proxy.cut();
    await until(() => b.cluster.bus.view("a")?.size === 1 && b.resyncs.length > 0 && c.resyncs.length > 0);
    expect(devices(c.cluster.bus.view("a"))).toEqual(["desktop"]);
    await until(async () => await b.cluster.others() === 1);
    hold.resolve();
    await turn;
    // The replica comes back, finds that it was removed and gets a fresh view.
    proxy.heal();
    await until(() => a.cluster.held() && a.resyncs.length > 0 && a.cluster.bus.view("a")?.size === 1);
  }, 20_000);

  test("a short disconnect without lost events does not resync, a lost event does", async () => {
    const prefix = testPrefix();
    const proxy = await redisProxy();
    cleanup.push(() => proxy.close());
    const slow = { memberTtlMs: 8000, heartbeatMs: 200 };
    const a = await replica(prefix, { url: proxy.url, ...slow });
    const b = await replica(prefix, slow);
    await a.cluster.bus.join("a");
    proxy.cut();
    await Bun.sleep(100);
    proxy.heal();
    await until(() => a.cluster.link.redis.status === "ready");
    await Bun.sleep(1000);
    expect(a.resyncs).toEqual([]);
    await b.cluster.bus.publish("a", "ping");
    await until(() => a.bodies().length === 1);
    proxy.cut();
    await b.cluster.bus.publish("a", "lost");
    proxy.heal();
    await until(() => a.resyncs.length === 1);
    await b.cluster.bus.publish("a", "after");
    await until(() => a.bodies().at(-1) === "after");
    expect(a.bodies()).not.toContain("lost");
  }, 20_000);

  test("a publish that Redis did not confirm becomes a resync", async () => {
    const prefix = testPrefix();
    const proxy = await redisProxy();
    cleanup.push(() => proxy.close());
    const a = await replica(prefix, { url: proxy.url, memberTtlMs: 8000 });
    const b = await replica(prefix);
    await b.cluster.bus.join("a");
    proxy.cut();
    await a.cluster.bus.publish("a", "unconfirmed");
    expect(b.resyncs).toEqual([]);
    proxy.heal();
    await until(() => b.resyncs.length === 1);
  }, 20_000);

  test("a deleted database is noticed and entries come back with the latest owner", async () => {
    const prefix = testPrefix();
    const a = await replica(prefix), b = await replica(prefix);
    for (const { cluster } of [a, b]) await cluster.bus.join("a");
    const first = (await a.cluster.bus.claim("a", "phone", '"c1"'))!;
    const second = (await b.cluster.bus.claim("a", "phone", '"c2"'))!;
    const keys = await a.cluster.link.call<string[]>("KEYS", `${prefix}*`);
    await a.cluster.link.call("DEL", ...keys);
    await until(() => a.resyncs.length > 0 && b.resyncs.length > 0);
    expect(await a.cluster.bus.restore("a", "phone", first.gen, '"c1"')).toBe(true);
    expect(await b.cluster.bus.restore("a", "phone", second.gen, '"c2"')).toBe(true);
    expect(await a.cluster.bus.restore("a", "phone", first.gen, '"c1"')).toBe(false);
    await until(() => a.cluster.bus.view("a")?.get("phone")?.gen === second.gen);
    const third = (await a.cluster.bus.claim("a", "phone", '"c3"'))!;
    expect(third.gen).toBeGreaterThan(second.gen);
  }, 20_000);

  test("direct messages keep their order and report a missing replica", async () => {
    const prefix = testPrefix();
    const got: string[] = [];
    const a = await replica(prefix), b = await replica(prefix, { peer: (from, body) => { got.push(`${from}/${body}`); } });
    for (let i = 0; i < 50; i++) void a.cluster.send(b.cluster.instance, String(i));
    await until(() => got.length === 50);
    expect(got).toEqual(Array.from({ length: 50 }, (_, i) => `${a.cluster.instance}/${i}`));
    await b.cluster.close();
    expect(await a.cluster.send(b.cluster.instance, "x")).toBe(false);
  });

  test("windows and periodic turns are shared", async () => {
    const prefix = testPrefix();
    const replicas: Cluster[] = [(await replica(prefix)).cluster, (await replica(prefix)).cluster];
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => replicas[i % 2]!.window("login", 5).take("ip")));
    expect(results.filter(wait => wait === 0)).toHaveLength(5);
    expect(await replicas[0]!.window("login", 5).check("ip")).toBeGreaterThan(50_000);
    expect(await replicas[0]!.window("login", 5).check("other")).toBe(0);
    const turns = await Promise.all(replicas.map(cluster => cluster.turn("sweep", 60_000)));
    expect(turns.sort()).toEqual([false, true]);
  });
});
