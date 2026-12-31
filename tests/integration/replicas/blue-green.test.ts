// How Berth deploys one API without Redis: the new version starts beside the old one, all traffic moves at once when it
// is healthy, and the old version stops half a minute later. Open connections stay where they are until something closes them.
import { afterEach, describe, expect, test } from "bun:test";
import { canRunReplicas, type Replica, startReplicas, until } from "./harness.ts";
import { keepSending, webAndMachine } from "./people.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); }, 30_000);

/** A checkout of the release that production comes from, with its dependencies. */
const previous = Bun.env.BOSUN_TEST_PREVIOUS_SOURCE;

describe.skipIf(!canRunReplicas)("a blue-green deployment of one API", () => {
  const setup = async (source?: string) => {
    const cluster = await startReplicas({ apis: 0, relays: 0 });
    cleanup.push(() => cluster.close());
    const old = await cluster.start("api", { redis: false, ...(source !== undefined && { source }) });
    cluster.api.prefer(old.name);
    const both = await webAndMachine(cluster, {}, {});
    cleanup.push(both.close);
    // Pairing leaves the balancer without a preference.
    cluster.api.prefer(old.name);
    const thread = await both.create("start");
    await until(() => both.answers(thread).length === 1, 10_000, "the first answer");
    return { cluster, old, both, thread };
  };
  const said = (replica: Replica, event: string) => replica.logs.filter(line => line.includes(`"${event}"`)).length;

  test("both sides move to the new version within seconds, and no message is lost, doubled or out of order", async () => {
    const { cluster, old, both, thread } = await setup();
    const traffic = keepSending(both, thread);
    const next = await cluster.start("api", { redis: false });
    await Bun.sleep(1000);
    expect(cluster.api.sockets(old.name)).toBe(2);
    expect(said(next, "serving_started")).toBe(0);

    // Berth changes the routes. A request of any visitor reaches the new version.
    cluster.api.prefer(next.name);
    const at = performance.now();
    await both.page.fetch(cluster.api.http + "/api/auth/get-session");
    await until(() => cluster.api.sockets(next.name) === 2, 15_000, "both sides on the new version");
    const moved = Math.round(performance.now() - at);
    expect(said(old, "serving_taken_over")).toBe(1);
    await Bun.sleep(1000);
    expect(await cluster.stop(old)).toBe(0);
    expect(await traffic.finish()).toBeGreaterThan(5);
    expect(both.row()?.online).toBe(true);
    expect(said(next, "serving_taken_over")).toBe(0);
    console.log(JSON.stringify({ blueGreen: { bothSidesMovedMs: moved } }));
  }, 90_000);

  test("without any request in between, the clients move when the old version stops", async () => {
    const { cluster, old, both, thread } = await setup();
    const traffic = keepSending(both, thread);
    const next = await cluster.start("api", { redis: false });
    cluster.api.prefer(next.name);
    await Bun.sleep(1500);
    expect(await cluster.stop(old)).toBe(0);
    await until(() => cluster.api.sockets(next.name) === 2, 15_000, "both sides on the new version");
    expect(await traffic.finish()).toBeGreaterThan(5);
  }, 90_000);

  test("a new version that does not start leaves the old one alone", async () => {
    const { cluster, old, both, thread } = await setup();
    const traffic = keepSending(both, thread);
    const broken = await cluster.start("api", { redis: false, waitReady: false, env: { BOSUN_API_RECOVERY_CHECKPOINT_FILE: "/nowhere/witness" } });
    expect(await broken.exited).not.toBe(0);
    cluster.api.remove(broken.name);
    // And one that is healthy but is taken away before it gets traffic.
    const unused = await cluster.start("api", { redis: false });
    expect(await cluster.stop(unused)).toBe(0);
    await Bun.sleep(500);
    expect(cluster.api.sockets(old.name)).toBe(2);
    expect(said(old, "serving_taken_over")).toBe(0);
    expect(await traffic.finish()).toBeGreaterThan(5);
  }, 90_000);

  test("after a rollback the old version works again", async () => {
    const { cluster, old, both, thread } = await setup();
    const traffic = keepSending(both, thread);
    const next = await cluster.start("api", { redis: false });
    cluster.api.prefer(next.name);
    await both.page.fetch(cluster.api.http + "/api/auth/get-session");
    await until(() => cluster.api.sockets(next.name) === 2, 15_000, "both sides on the new version");
    // Berth gives the old version its traffic back and removes the new one.
    cluster.api.prefer(old.name);
    const at = performance.now();
    expect(await cluster.stop(next)).toBe(0);
    await until(() => cluster.api.sockets(old.name) === 2, 20_000, "both sides on the old version again");
    console.log(JSON.stringify({ rollback: { bothSidesBackMs: Math.round(performance.now() - at) } }));
    expect(await traffic.finish()).toBeGreaterThan(5);
  }, 90_000);

  test.skipIf(!previous)("the first deployment over a release that holds the lock for its whole life, and back", async () => {
    const { cluster, old, both, thread } = await setup(previous);
    const traffic = keepSending(both, thread);
    const next = await cluster.start("api", { redis: false });
    await Bun.sleep(500);
    expect(cluster.api.sockets(old.name)).toBe(2);
    cluster.api.prefer(next.name);
    await Bun.sleep(1000);
    const at = performance.now();
    expect(await cluster.stop(old)).toBe(0);
    await until(() => cluster.api.sockets(next.name) === 2, 30_000, "both sides on the new version");
    const moved = Math.round(performance.now() - at);
    expect(await traffic.finish()).toBeGreaterThan(5);

    const second = keepSending(both, thread);
    const back = await cluster.start("api", { source: previous! });
    cluster.api.prefer(back.name);
    await until(() => cluster.api.sockets(back.name) === 2, 30_000, "both sides on the previous release");
    expect(await cluster.stop(next)).toBe(0);
    expect(await second.finish()).toBeGreaterThan(5);
    console.log(JSON.stringify({ firstDeployment: { bothSidesMovedAfterStopMs: moved } }));
  }, 120_000);
});
