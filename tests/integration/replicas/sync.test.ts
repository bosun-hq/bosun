import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { DeviceList, deviceSigner, parseDeviceEntry, revokeEntry } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { generateKeyPairSync } from "node:crypto";
import { bosunPaths } from "../../../apps/bosund/src/config.ts";
import { canRunReplicas, startReplicas, until, type ReplicaCluster } from "./harness.ts";
import { connectDevice, webAndMachine } from "./people.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); }, 30_000);

describe.skipIf(!canRunReplicas)("a web page and a Mac on different API replicas", () => {
  let cluster: ReplicaCluster;
  let a: string;
  let b: string;
  beforeAll(async () => {
    cluster = await startReplicas({ relays: 0 });
    [a, b] = cluster.api.ready() as [string, string];
  }, 30_000);
  afterAll(() => cluster?.close());

  const pair = async () => {
    await until(() => cluster.api.sockets() === 0, 5000, "the connections of the last test closed");
    const both = await webAndMachine(cluster, { replica: a }, { replica: b });
    cleanup.push(both.close);
    // The page and the daemon really are on different replicas.
    expect([cluster.api.sockets(a), cluster.api.sockets(b)]).toEqual([1, 1]);
    return both;
  };

  test("pair once, exchange messages and approve work", async () => {
    const both = await pair();
    // The invitation was used up for every replica.
    await expect(both.paired.join(both.paired.locator, bosunPaths(both.paired.home + "/again"))).rejects.toThrow();
    const thread = await both.create("hello from the page");
    await until(() => both.answers(thread).length === 1, 10_000, "the answer");
    await both.session.sendMessage(thread, "approve ls");
    const approval = () => both.items(thread).find(item => item.kind === "approval");
    await until(approval, 10_000, "the approval request");
    await both.session.approve(thread, approval()!.id, "approve_once");
    await until(() => both.answers(thread).length === 2, 10_000, "the approved command");
    expect(both.answers(thread)).toEqual(["echo: hello from the page", "done"]);
    await both.daemon.stop();
    await until(() => !both.row()?.online, 5_000, "the machine offline");
  }, 40_000);

  test("many threads written at once arrive complete, in order and once", async () => {
    const both = await pair();
    // Few enough that no device reaches its message rate limit.
    const threads: string[] = [];
    for (let i = 0; i < 3; i++) threads.push(await both.create(`thread ${i}`));
    for (let round = 0; round < 8; round++) {
      await Promise.all(threads.map((thread, i) => both.session.sendMessage(thread, `${i}.${round}`)));
      await until(() => threads.every(thread => both.answers(thread).length === round + 2), 15_000, `round ${round}`);
    }
    threads.forEach((thread, i) => {
      expect(both.answers(thread)).toEqual([`echo: thread ${i}`, ...Array.from({ length: 8 }, (_, round) => `echo: ${i}.${round}`)]);
    });
  }, 60_000);

  test("a machine that moved to the other replica stays online when its old connection ends late", async () => {
    const both = await pair();
    await both.daemon.stop();
    await until(() => !both.row()?.online, 5000, "the machine offline");
    const keys = await both.machineKeys();
    const old = await connectDevice(cluster, both.accountId, keys, b);
    await until(() => both.row()?.online, 5000, "the machine online");
    const current = await connectDevice(cluster, both.accountId, keys, a);
    old.close();
    await until(() => cluster.api.sockets(b) === 0, 5000, "the old connection closed");
    await Bun.sleep(300);
    expect(both.row()?.online).toBe(true);
    current.close();
    await until(() => !both.row()?.online, 5000, "the machine offline");
  }, 40_000);

  test("a removed machine loses its connection on the other replica and cannot come back on any", async () => {
    const both = await pair();
    const keys = await both.keys();
    both.session.close();
    const page = await connectDevice(cluster, both.accountId, keys, a);
    cleanup.push(page.close);
    page.send({ v: 0, t: "devs", account: both.accountId, after: 0 });
    const end = await page.take("devs_end");
    const list = new DeviceList(both.accountId);
    for (const message of page.inbox.filter(message => message.t === "dev")) list.append(parseDeviceEntry(message));
    expect(list.head?.seq).toBe((end.head as { seq: number }).seq);
    page.send(revokeEntry(list, deviceSigner(keys), both.paired.device, Date.now()));
    await page.take("dev_appended");
    await until(() => cluster.api.sockets(b) === 0, 5000, "the machine's connection closed");
    await until(() => both.daemon.revoked.length > 0, 5000, "the daemon told");
    expect(both.daemon.revoked).toContain(true);
    const machine = await both.machineKeys();
    for (const name of [a, b]) await expect(connectDevice(cluster, both.accountId, machine, name)).rejects.toThrow("4403 revoked");
  }, 40_000);

  test("an approval request is pushed once", async () => {
    const both = await pair();
    const path = `/${crypto.randomUUID()}`;
    const subscriber = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
    const p256dh = Buffer.concat([Buffer.from([4]), Buffer.from(subscriber.x!, "base64url"), Buffer.from(subscriber.y!, "base64url")]).toString("base64url");
    expect(await both.session.registerWebPush({ endpoint: `https://push.example.test${path}`, p256dh, auth: b64u(crypto.getRandomValues(new Uint8Array(16))) })).toBe(true);
    const pushes = () => cluster.providers.pushes.filter(push => push.path === path).length;
    const thread = await both.create("approve ls");
    await until(() => both.items(thread).some(item => item.kind === "approval"), 10_000, "the approval request");
    await until(() => pushes() > 0, 10_000, "the push");
    // Both replicas run their push sweep in this time.
    await Bun.sleep(3000);
    expect(pushes()).toBe(1);
  }, 40_000);
});
