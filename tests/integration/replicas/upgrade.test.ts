import { afterEach, describe, expect, test } from "bun:test";
import { canRunReplicas, startReplicas, until } from "./harness.ts";
import { keepSending, webAndMachine } from "./people.ts";

/** A checkout of a release that holds a lock for as long as it runs, with its dependencies. */
const previous = Bun.env.BOSUN_TEST_PREVIOUS_SOURCE;
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); }, 30_000);

describe.skipIf(!canRunReplicas || !previous)("the change from one API to replicas", () => {
  test("new replicas are ready beside the old API, work when it stops, and the old one can come back", async () => {
    const cluster = await startReplicas({ apis: 0, relays: 0 });
    cleanup.push(() => cluster.close());
    const old = await cluster.start("api", { source: previous! });
    const both = await webAndMachine(cluster, {}, {});
    cleanup.push(both.close);
    const thread = await both.create("before");
    await until(() => both.answers(thread).length === 1, 10_000, "the first answer");
    const traffic = keepSending(both, thread);

    const next = [await cluster.start("api", { waitReady: false }), await cluster.start("api", { waitReady: false })];
    await until(() => cluster.api.ready().length === 3, 20_000, "both new replicas ready");
    cluster.api.prefer(next[0]!.name);
    await Bun.sleep(1000);
    expect(next.some(replica => replica.logs.some(line => line.includes("serving_started")))).toBe(false);
    let at = performance.now();
    await cluster.stop(old);
    cluster.api.prefer();
    await until(() => cluster.api.sockets() === 2, 15_000, "both sides back");
    const away = performance.now() - at;
    expect(await traffic.finish()).toBeGreaterThan(0);

    const second = keepSending(both, thread);
    at = performance.now();
    await Promise.all(next.map(replica => cluster.stop(replica)));
    await cluster.start("api", { source: previous! });
    const back = performance.now() - at;
    await until(() => cluster.api.sockets() === 2, 20_000, "both sides on the old API");
    await second.finish();
    const session = await both.page.fetch(cluster.api.http + "/api/auth/get-session");
    expect(await session.json()).toMatchObject({ session: {} });
    console.log(JSON.stringify({ upgrade: { clientsBackMs: Math.round(away) }, rollback: { noReadyApiMs: Math.round(back) } }));
  }, 100_000);
});
