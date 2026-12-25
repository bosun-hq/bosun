import { afterEach, describe, expect, test } from "bun:test";
import { canRunReplicas, rollOut, startReplicas, until, watchService } from "./harness.ts";
import { keepSending, type Route, webAndMachine } from "./people.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); }, 30_000);

describe.skipIf(!canRunReplicas)("changing the replicas of a running API", () => {
  const setup = async (apis: number) => {
    const cluster = await startReplicas({ apis, relays: 0 });
    cleanup.push(() => cluster.close());
    const names = cluster.api.ready();
    const web: Route = { replica: names[0]! };
    const machine: Route = { replica: names.at(-1)! };
    const both = await webAndMachine(cluster, web, machine);
    cleanup.push(both.close);
    // From here on every new connection takes the replica the balancer gives.
    delete web.replica;
    delete machine.replica;
    const thread = await both.create("start");
    await until(() => both.answers(thread).length === 1, 10_000, "the first answer");
    return { cluster, both, thread };
  };

  test("a rolling update keeps two replicas ready, starts one extra, fails no request and loses no message", async () => {
    const { cluster, both, thread } = await setup(2);
    const before = cluster.replicas("api").map(replica => replica.name);
    const watched = watchService(cluster, "api", "/v0/auth/providers");
    const traffic = keepSending(both, thread);
    await Bun.sleep(300);
    await rollOut(cluster, "api");
    await Bun.sleep(1500);
    const sent = await traffic.finish();
    const seen = await watched();
    expect(sent).toBeGreaterThan(5);
    expect(seen).toMatchObject({ fewestReady: 2, mostRunning: 3, failures: [] });
    const now = cluster.api.ready();
    expect(now).toHaveLength(2);
    for (const name of now) {
      expect(before).not.toContain(name);
      expect(cluster.api.served.get(name)!.requests).toBeGreaterThan(0);
    }
    expect(both.row()?.online).toBe(true);
  }, 90_000);

  test("one replica grows to three and shrinks to one again", async () => {
    const { cluster, both, thread } = await setup(1);
    const [first] = cluster.replicas("api");
    const watched = watchService(cluster, "api", "/v0/auth/providers");
    const traffic = keepSending(both, thread);
    const added = await Promise.all([cluster.start("api"), cluster.start("api")]);
    expect(cluster.api.ready()).toHaveLength(3);
    await Bun.sleep(500);
    for (const { name } of added) expect(cluster.api.served.get(name)!.requests).toBeGreaterThan(0);
    // The replica that both sides are connected to goes, and then one of the new ones.
    await cluster.stop(first!);
    await cluster.stop(added[0]!);
    await until(() => cluster.api.sockets(added[1]!.name) === 2, 15_000, "both on the last replica");
    await traffic.finish();
    const seen = await watched();
    expect(seen).toMatchObject({ fewestReady: 1, mostRunning: 3, failures: [] });
  }, 90_000);
});
