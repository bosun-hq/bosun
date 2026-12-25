import { afterEach, describe, expect, test } from "bun:test";
import { canRunReplicas, startReplicas, until, type Replica, type ReplicaCluster } from "./harness.ts";
import { keepSending, sendUntilTaken, webAndMachine } from "./people.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); }, 30_000);

describe.skipIf(!canRunReplicas)("failures of a replica, Redis or PostgreSQL", () => {
  const setup = async () => {
    const cluster = await startReplicas({ relays: 0 });
    cleanup.push(() => cluster.close());
    const [web, machine] = cluster.replicas("api") as [Replica, Replica];
    const routes = { web: { replica: web.name } as { replica?: string }, machine: { replica: machine.name } as { replica?: string } };
    const both = await webAndMachine(cluster, routes.web, routes.machine);
    cleanup.push(both.close);
    const thread = await both.create("start");
    await until(() => both.answers(thread).length === 1, 10_000, "the first answer");
    return { cluster, both, thread, web, machine, routes };
  };

  test.each(["web", "machine"] as const)("the replica of the %s is killed: the other takes over and no message is lost or doubled", async side => {
    const { cluster, both, thread, routes, ...replicas } = await setup();
    const traffic = keepSending(both, thread);
    await Bun.sleep(500);
    delete routes[side].replica;
    const at = performance.now();
    await cluster.stop(replicas[side], "SIGKILL");
    const survivor = replicas[side === "web" ? "machine" : "web"].name;
    await until(() => cluster.api.sockets(survivor) === 2, 10_000, "both on the other replica");
    const moved = performance.now() - at;
    await Bun.sleep(1000);
    expect(await traffic.finish()).toBeGreaterThan(3);
    // A replica that died in the middle of a turn makes both sides connect again a few seconds later.
    await until(() => both.row()?.online, 10_000, "the machine online");
    expect(moved).toBeLessThan(5000);
  }, 60_000);

  test("a machine that dies with its replica is shown offline soon", async () => {
    const { cluster, both, machine } = await setup();
    // Its route still names the dead replica, so it cannot come back.
    await cluster.stop(machine, "SIGKILL");
    const at = performance.now();
    await until(() => !both.row()?.online, 15_000, "the machine offline");
    expect(performance.now() - at).toBeLessThan(12_000);
  }, 60_000);

  test("Redis restarts without its data: both sides continue where they were", async () => {
    const { cluster, both, thread } = await setup();
    const traffic = keepSending(both, thread);
    await Bun.sleep(300);
    cluster.redis.cut();
    await cluster.forgetRedis();
    await Bun.sleep(1500);
    cluster.redis.heal();
    await Bun.sleep(1500);
    await traffic.finish();
    await until(() => both.row()?.online, 10_000, "the machine online");
    expect(cluster.replicas("api")).toHaveLength(2);
  }, 60_000);

  test("Redis is unreachable for long: the replicas stop taking traffic instead of diverging, stay alive, and recover", async () => {
    const { cluster, both, thread } = await setup();
    cluster.redis.freeze();
    await until(() => cluster.api.ready().length === 0, 15_000, "no replica ready");
    await until(() => cluster.api.sockets() === 0, 15_000, "every connection closed");
    for (const { port } of cluster.replicas("api")) expect((await fetch(`http://127.0.0.1:${port}/health/live`)).status).toBe(200);
    const pending = sendUntilTaken(both, thread, "written meanwhile");
    cluster.redis.heal();
    await pending;
    await until(() => both.answers(thread).length === 2, 10_000, "the answer");
    expect(both.answers(thread)).toEqual(["echo: start", "echo: written meanwhile"]);
    await until(() => both.row()?.online, 10_000, "the machine online");
  }, 90_000);

  test("PostgreSQL goes away: the replicas end, and restarted ones wait for it and take over", async () => {
    const { cluster, both, thread, web, machine, routes } = await setup();
    delete routes.web.replica;
    delete routes.machine.replica;
    cluster.postgres.cut();
    // Without its lease a replica cannot know whether it may still write.
    expect(await Promise.all([web.exited, machine.exited])).toEqual([1, 1]);
    for (const { name } of [web, machine]) cluster.api.remove(name);
    // The platform starts them again.
    const restarted = await Promise.all([cluster.start("api", { waitReady: false }), cluster.start("api", { waitReady: false })]);
    await until(() => restarted.every(({ logs }) => logs.some(line => line.includes("waiting_for_postgres"))), 10_000, "both waiting");
    for (const { port } of restarted) expect((await fetch(`http://127.0.0.1:${port}/health/live`)).status).toBe(200);
    expect(cluster.api.ready()).toEqual([]);
    const pending = sendUntilTaken(both, thread, "written meanwhile");
    cluster.postgres.heal();
    const at = performance.now();
    await until(() => cluster.api.ready().length === 2, 10_000, "both ready");
    expect(performance.now() - at).toBeLessThan(5000);
    await pending;
    await until(() => both.answers(thread).length === 2, 20_000, "the answer");
    expect(both.answers(thread)).toEqual(["echo: start", "echo: written meanwhile"]);
    await until(() => both.row()?.online, 10_000, "the machine online");
  }, 90_000);
});
