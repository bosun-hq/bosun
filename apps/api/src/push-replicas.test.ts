// Two push services with their own Redis and PostgreSQL connections stand for two replicas.
import { afterEach, describe, expect, test } from "bun:test";
import { ed25519Sign, x25519PublicKey } from "@bosun/crypto";
import {
  accountKey, activityRowContext, activityRowSigningBytes, addEntry, createAccount, createDevice, deviceSigner, DeviceList,
  genesisEntry, joinRequest, signActivityKey, type PushDelivery,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { testCluster, testPrefix, testRedisUrl } from "../../../packages/cluster/src/test-redis.ts";
import { RelayPush, type PushDeliveryResult } from "./push.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
const key = b64u(x25519PublicKey(new Uint8Array(32).fill(17)));

type Deliver = (delivery: PushDelivery, replica: number) => Promise<PushDeliveryResult>;

async function fixture(deliver: Deliver) {
  const database = await testPostgresDatabase(testPostgresUrl!);
  cleanup.push(() => database.close());
  const prefix = testPrefix();
  const { keys: { account }, keys } = createAccount();
  const phone = createDevice("client"), machine = createDevice("machine");
  const list = new DeviceList(account);
  list.append(genesisEntry(keys, joinRequest(phone, account), 1));
  list.append(accountKey({ list, author: phone, at: 2 }).entry);
  list.append(addEntry(list, deviceSigner(phone), joinRequest(machine, account), 3));
  const clock = { now: 100_000 };
  const state = { enabled: true, list };
  const sent: { replica: number; delivery: PushDelivery }[] = [];
  const replicas = await Promise.all([0, 1].map(async index => {
    const store = await testPostgresStore(database.url);
    cleanup.push(() => store.close());
    const cluster = await testCluster({ prefix });
    cleanup.push(() => cluster.close());
    const inFlight = new Set<Promise<void>>();
    const run = <T>(fn: () => T | Promise<T>) => cluster.actors.run(account, fn);
    const push = new RelayPush(store, {
      capabilities: { apns: true, fcm: false, web: false },
      deliver(delivery) { sent.push({ replica: index, delivery }); return deliver(delivery, index); },
    }, () => clock.now, (_account, fn) => run(() => fn(state)), work => { inFlight.add(work.catch(() => {})); }, false, cluster);
    await push.ready;
    const settle = async () => { for (const work of inFlight) { await work; inFlight.delete(work); } };
    return {
      cluster, push, settle,
      machine: (message: object) => run(() => push.handle(machine.device, state, { v: 0, ...message })),
      phone: (message: object) => run(() => push.handle(phone.device, state, { v: 0, ...message })),
      notifyAccount: () => run(() => push.notifyAccountClients(account, list, "device_join")),
      async sweep() {
        const accounts = await push.accounts();
        for (const id of accounts) { expect(id).toBe(account); await run(() => push.sweep(state)); }
        await settle();
        return accounts.length;
      },
    };
  }));
  const [a, b] = replicas as [typeof replicas[0], typeof replicas[0]];
  const register = (target: typeof a, update: string | null = null) => target.phone({ t: "push_register", notification: "aa",
    activity: { token: "bb", ...signActivityKey(account, phone, key, clock.now) }, update });
  const notify = (target: typeof a, n: number) => target.machine({ t: "push_notify", kind: "wake", id: b64u(new Uint8Array(32).fill(n)) });
  const row = (target: typeof a, active = true) => {
    const body = new Uint8Array(80).fill(clock.now % 251);
    const sig = ed25519Sign(machine.sign.seed, activityRowSigningBytes(activityRowContext(account, phone.device, key), body));
    return target.machine({ t: "push_activity", to: phone.device, key, active, alert: false, at: clock.now, sealed: b64u(Buffer.concat([body, sig])) });
  };
  const settle = async () => { await a.settle(); await b.settle(); };
  return { a, b, clock, sent, register, notify, row, settle };
}

describe.skipIf(!testRedisUrl || !testPostgresUrl)("push with two replicas", () => {
  test("one notice that reaches both replicas is sent once, and limits count for both", async () => {
    const f = await fixture(async () => "accepted");
    await f.register(f.a);
    await Promise.all(Array.from({ length: 6 }, (_, i) => f.notify(i % 2 ? f.a : f.b, 1)));
    await f.settle();
    expect(f.sent).toHaveLength(1);
    const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => f.notify(i % 2 ? f.a : f.b, i + 2)));
    expect(replies.filter(reply => reply && "code" in reply && reply.code === "rate_limit")).toHaveLength(4);
    await f.settle();
    expect(f.sent).toHaveLength(3);
    expect(await Promise.all([f.a.notifyAccount(), f.b.notifyAccount()])).toEqual([1, 1]);
    await f.settle();
    expect(f.sent).toHaveLength(4);
  });

  test("the other replica repeats a refused notice, and each sweep is claimed once", async () => {
    const f = await fixture(async (_, replica) => replica === 0 ? "retry" : "accepted");
    await f.register(f.a);
    await f.notify(f.a, 1);
    await f.settle();
    await f.a.cluster.close();
    f.clock.now += 6000;
    expect(await f.b.sweep()).toBe(1);
    expect(f.sent.map(({ replica }) => replica)).toEqual([0, 1]);
    f.clock.now += 60_000;
    expect(await f.b.sweep()).toBe(0);
  });

  test("two sweeps at once send a retry once", async () => {
    let refuse = true;
    const f = await fixture(async () => refuse ? "retry" : "accepted");
    await f.register(f.a);
    await f.notify(f.b, 1);
    await f.settle();
    refuse = false;
    f.clock.now += 6000;
    const claimed = await Promise.all([f.a.sweep(), f.b.sweep()]);
    expect(claimed.sort()).toEqual([0, 1]);
    expect(f.sent).toHaveLength(2);
  });

  test("a notice whose replica died while sending is not repeated", async () => {
    const f = await fixture(() => new Promise(() => {}));
    await f.register(f.a);
    await f.notify(f.a, 1);
    await f.a.cluster.close();
    f.clock.now += 6000;
    expect(await f.b.sweep()).toBe(1);
    f.clock.now += 60_000;
    expect(await f.b.sweep()).toBe(1);
    f.clock.now += 6000;
    expect(await f.b.sweep()).toBe(0);
    expect(f.sent).toHaveLength(1);
  });

  test("an activity goes on when machine and phone use another replica", async () => {
    const f = await fixture(async () => "accepted");
    await f.register(f.a);
    await f.row(f.a);
    await f.settle();
    // The other replica knows that the activity has started, so it does not start a second one.
    f.clock.now += 6000;
    await f.row(f.b);
    await f.settle();
    f.clock.now += 6000;
    await f.register(f.b, "cc");
    await f.settle();
    f.clock.now += 6000;
    await f.row(f.a, false);
    await f.settle();
    expect(f.sent.map(({ replica, delivery }) => [replica, delivery.kind === "activity" && "event" in delivery && delivery.event]))
      .toEqual([[0, "start"], [1, "update"], [0, "end"]]);
  });

  test("an activity update without a result is sent again by another replica", async () => {
    const f = await fixture(async (_, replica) => replica === 0 ? new Promise(() => {}) : "accepted");
    await f.register(f.a, "cc");
    await f.row(f.a);
    f.clock.now += 6000;
    await f.b.sweep();
    expect(f.sent).toHaveLength(1);
    for (const wait of [54_000, 6000, 6000]) { f.clock.now += wait; await f.b.sweep(); }
    expect(f.sent.map(({ replica }) => replica)).toEqual([0, 1]);
  });

  test("lost Redis data does not repeat a notice", async () => {
    const f = await fixture(async () => "retry");
    await f.register(f.a);
    await f.notify(f.a, 1);
    await f.settle();
    const { link } = f.a.cluster;
    await link.call("DEL", ...await link.call<string[]>("KEYS", link.key("push*")));
    f.clock.now += 6000;
    await f.notify(f.b, 1);
    expect(await f.b.sweep()).toBe(0);
    expect(f.sent).toHaveLength(1);
  });
});
