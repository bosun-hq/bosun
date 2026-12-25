import { afterEach, describe, expect, test } from "bun:test";
import { buildCommand, type DeviceIdentity, DeviceList, parseDeviceEntry } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { canRunReplicas, rollOut, startReplicas, until, watchService, type Replica, type ReplicaCluster } from "./harness.ts";
import { connectDevice, connectLive, type Route, webAndMachine } from "./people.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); }, 30_000);

describe.skipIf(!canRunReplicas)("live connections over relay replicas", () => {
  /** The account's own device keys on two live connections, with the production client of the live relay. */
  const setup = async () => {
    const cluster = await startReplicas();
    cleanup.push(() => cluster.close());
    const apis = cluster.api.ready();
    const relays = cluster.replicas("relay") as [Replica, Replica];
    const both = await webAndMachine(cluster, { replica: apis[0]! }, { replica: apis[1]! });
    cleanup.push(both.close);
    // The daemon keeps a live connection of its own.
    await until(() => cluster.relay.sockets() === 1, 10_000, "the daemon on a relay");
    await both.daemon.stop();
    both.session.close();
    const phone = await side(cluster, both.accountId, await both.keys(), apis[0]!, { replica: relays[0].name });
    const machine = await side(cluster, both.accountId, await both.machineKeys(), apis[1]!, { replica: relays[1].name });
    phone.api.send({ v: 0, t: "devs", account: both.accountId, after: 0 });
    await phone.api.take("devs_end");
    const list = new DeviceList(both.accountId);
    for (const message of phone.api.inbox.filter(message => message.t === "dev")) list.append(parseDeviceEntry(message));
    // The relay tells a device about those that connect after it.
    await until(() => phone.peers.get(machine.device), 10_000, "the phone to see the machine");
    expect([cluster.relay.sockets(relays[0].name), cluster.relay.sockets(relays[1].name)]).toEqual([1, 1]);
    return { cluster, phone, machine, relays, stream: () => stream(list, phone, machine) };
  };

  async function side(cluster: ReplicaCluster, account: string, keys: DeviceIdentity, api: string, route: Route) {
    const connection = await connectDevice(cluster, account, keys, api);
    // As in the clients, the live connection starts after the mailbox.
    await connection.take("mailbox_end");
    const live = connectLive(cluster, account, keys, connection, route);
    cleanup.push(connection.close, live.stop);
    return { keys, device: keys.device, api: connection, route, ...live };
  }
  type Side = Awaited<ReturnType<typeof side>>;

  /** Sends frames one way until told to finish. Every frame the relay took has to arrive, or come back as undeliverable. */
  function stream(list: DeviceList, from: Side, to: Side) {
    const sent: string[] = [];
    let running = true;
    const start = { from: from.inbox.length, to: to.inbox.length };
    const done = (async () => {
      while (running) {
        const id = `pty_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`;
        const cmd = buildCommand({ list, from: from.keys, to: to.device, id, body: { op: "terminal_input", n: sent.length } });
        if (from.live.send(JSON.stringify({ v: 0, t: "device_direct", cmd }))) sent.push(id);
        await Bun.sleep(5);
      }
    })();
    return async () => {
      running = false;
      await done;
      const arrived = () => to.inbox.slice(start.to).filter(message => message.t === "device_direct").map(message => (message.cmd as { id: string }).id);
      const refused = () => from.inbox.slice(start.from).filter(message => message.t === "error").map(message => String(message.id));
      await until(() => new Set([...arrived(), ...refused()]).size === sent.length, 15_000, `an answer for each of ${sent.length} frames`);
      // Exactly once and in order.
      expect(arrived()).toEqual(sent.filter(id => arrived().includes(id)));
      return { sent: sent.length, arrived: arrived().length, refused: refused().length };
    };
  }

  test("frames cross between replicas complete and in order", async () => {
    const { stream } = await setup();
    const finish = stream();
    await Bun.sleep(2000);
    const result = await finish();
    expect(result.sent).toBeGreaterThan(100);
    expect(result).toMatchObject({ arrived: result.sent, refused: 0 });
  }, 60_000);

  test.each([0, 1] as const)("relay %i is killed: its device moves to the other and frames flow again", async index => {
    const { cluster, phone, machine, relays, stream } = await setup();
    const finish = stream();
    await Bun.sleep(300);
    const [moved, other] = index ? [machine, phone] : [phone, machine];
    delete moved.route.replica;
    await cluster.stop(relays[index], "SIGKILL");
    await until(() => moved.live.connected, 15_000, "the device on the other relay");
    await until(() => other.peers.get(moved.device), 15_000, "the other device to see it again");
    const at = machine.inbox.length;
    await until(() => machine.inbox.length > at + 50, 15_000, "frames after the change");
    const result = await finish();
    expect(result.arrived).toBeGreaterThan(50);
  }, 90_000);

  test("a rolling update of the relay keeps two ready and both devices connected again", async () => {
    const { cluster, phone, machine, stream } = await setup();
    delete phone.route.replica;
    delete machine.route.replica;
    const watched = watchService(cluster, "relay", "/health/live");
    const finish = stream();
    await rollOut(cluster, "relay");
    await until(() => phone.live.connected && machine.live.connected, 15_000, "both connected");
    const at = machine.inbox.length;
    await until(() => machine.inbox.length > at + 50, 15_000, "frames after the update");
    await finish();
    expect(await watched()).toMatchObject({ fewestReady: 2, mostRunning: 3, failures: [] });
  }, 90_000);
});
