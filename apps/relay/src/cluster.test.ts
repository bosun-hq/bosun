import { afterEach, describe, expect, test } from "bun:test";
import { ed25519PublicKey, ed25519Sign, issueRelayAccessToken, relayTransportAuthDigest } from "@bosun/crypto";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, type DeviceIdentity } from "@bosun/identity";
import { b64u, DIRECT_FLOW_READY, DIRECT_FLOW_REQUEST } from "@bosun/protocol";
import { fileURLToPath } from "node:url";
import { WebSocket as NodeWebSocket } from "ws-node";
import { tcpProxy, testCluster, testPrefix, testRedisUrl } from "../../../packages/cluster/src/test-redis.ts";
import type { RelayLimits } from "./limits.ts";
import { startLiveRelay } from "./server.ts";

const issuer = "https://account.example.test";
const origin = "wss://relay.example.test";
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });

async function until(check: () => boolean | Promise<boolean>, ms = 8000) {
  const deadline = performance.now() + ms;
  while (!await check()) {
    if (performance.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(5);
  }
}

type Frame = Record<string, unknown> & { t: string };
type Relay = { port: number };

function fixture() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const keys = new Map([["one", ed25519PublicKey(seed)]]);
  const prefix = testPrefix();
  const account = createAccount().keys;
  const phone = createDevice("client");
  const list = new DeviceList(account.account);
  list.append(genesisEntry(account, joinRequest(phone, account.account), 1));
  const add = (role: "client" | "machine") => {
    const device = createDevice(role);
    list.append(addEntry(list, deviceSigner(phone), joinRequest(device, account.account), list.head!.seq + 1));
    return device;
  };
  const machine = add("machine");
  const frame = (from: DeviceIdentity, to: DeviceIdentity, content = "x") => ({ v: 0, t: "device_direct", cmd: buildCommand({
    list, from, to: to.device, id: `pty_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`, body: { op: "terminal_input", content },
  }) });
  return {
    keys, prefix, phone, machine, add, frame, account: account.account,
    async relay({ url = testRedisUrl!, limits, shutdownDelayMs, memberTtlMs = 1500 }:
        { url?: string; limits?: Partial<RelayLimits>; shutdownDelayMs?: number; memberTtlMs?: number } = {}) {
      const relay = await startLiveRelay({ issuer, origin, keys, hostname: "127.0.0.1", ...(limits && { limits }),
        ...(shutdownDelayMs !== undefined && { shutdownDelayMs }), cluster: { url, prefix, memberTtlMs, heartbeatMs: 200 } });
      cleanup.push(relay.stop);
      return relay;
    },
    async connect(relay: Relay, device: DeviceIdentity, { flow = true } = {}) {
      const socket = new NodeWebSocket(`ws://127.0.0.1:${relay.port}/ws`);
      cleanup.push(() => socket.terminate());
      const inbox: Frame[] = [];
      const state: { closed?: { code: number; reason: string } } = {};
      socket.on("message", (data: Buffer) => inbox.push(JSON.parse(data.toString())));
      socket.on("close", (code: number, reason: Buffer) => { state.closed = { code, reason: reason.toString() }; });
      await new Promise<void>((resolve, reject) => { socket.once("open", () => resolve()); socket.once("error", reject); });
      const send = (value: unknown) => socket.send(JSON.stringify(value));
      const next = async (t?: string, ms = 8000) => {
        await until(() => inbox.length > 0, ms);
        const message = inbox.shift()!;
        if (t !== undefined) expect(message.t).toBe(t);
        return message;
      };
      const closed = async () => { await until(() => state.closed !== undefined); return state.closed!; };
      send({ v: 0, t: "hello", mode: "device", account: account.account, device: device.device });
      const challenge = await next("challenge");
      const iat = Math.floor(Date.now() / 1000);
      const token = issueRelayAccessToken({ iss: issuer, aud: origin, account: account.account, device: device.device,
        role: device.role, pub: b64u(device.sign.publicKey), iat, exp: iat + 120 }, "one", seed);
      const sig = ed25519Sign(device.sign.seed, relayTransportAuthDigest({ account: account.account, device: device.device,
        relay: origin, nonce: challenge.nonce as string, at: challenge.at as number }));
      send({ v: 0, t: "auth", token, sig: b64u(sig) });
      const welcome = await next();
      if (welcome.t === "welcome" && flow) {
        send(DIRECT_FLOW_REQUEST);
        await until(() => inbox.some(message => message.t === DIRECT_FLOW_READY.t));
        inbox.splice(inbox.findIndex(message => message.t === DIRECT_FLOW_READY.t), 1);
      }
      return { socket, inbox, send, next, closed, welcome, isClosed: () => state.closed !== undefined };
    },
  };
}
const presence = (device: DeviceIdentity, online: boolean) => ({ v: 0, t: "direct_presence", device: device.device, online });
const status = async (relay: Relay, path: string) => (await fetch(`http://127.0.0.1:${relay.port}${path}`)).status;

describe.skipIf(!testRedisUrl)("live relay replicas", () => {
  test("devices on different replicas exchange exact frames in order with receipts", async () => {
    const f = fixture();
    const [a, b] = [await f.relay(), await f.relay()];
    const phone = await f.connect(a, f.phone);
    const machine = await f.connect(b, f.machine);
    expect(await phone.next()).toEqual(presence(f.machine, true));
    const out = Array.from({ length: 200 }, (_, i) => f.frame(f.phone, f.machine, String(i)));
    const back = Array.from({ length: 200 }, (_, i) => f.frame(f.machine, f.phone, String(i)));
    for (let i = 0; i < 200; i++) { phone.send(out[i]); machine.send(back[i]); await Bun.sleep(i % 10 ? 0 : 5); }
    await until(() => phone.inbox.length === 400 && machine.inbox.length === 400);
    for (const [peer, sent, got] of [[phone, out, back], [machine, back, out]] as const) {
      expect(peer.inbox.filter(message => message.t === "forwarded").map(message => message.id)).toEqual(sent.map(({ cmd }) => cmd.id));
      expect(peer.inbox.filter(message => message.t === "device_direct")).toEqual(got as unknown as Frame[]);
    }
    expect(a.stats().bufferedBytes).toBe(0);
    expect(b.stats().bufferedBytes).toBe(0);
  }, 20_000);

  test("a device without a route, or with the same role, is unavailable on every replica", async () => {
    const f = fixture();
    const other = f.add("client");
    const [a, b] = [await f.relay(), await f.relay()];
    const phone = await f.connect(a, f.phone);
    await f.connect(b, other);
    for (const to of [f.machine, other]) {
      const frame = f.frame(f.phone, to);
      phone.send(frame);
      expect(await phone.next()).toEqual({ v: 0, t: "error", code: "direct_unavailable", id: frame.cmd.id });
    }
  });

  test("a new connection on another replica replaces the old one, with ordered notices", async () => {
    const f = fixture();
    const [a, b, c] = [await f.relay(), await f.relay(), await f.relay()];
    const phone = await f.connect(c, f.phone);
    const old = await f.connect(a, f.machine);
    const current = await f.connect(b, f.machine);
    expect(await old.closed()).toEqual({ code: 4409, reason: "replaced" });
    for (const online of [true, false, true]) expect(await phone.next()).toEqual(presence(f.machine, online));
    const frame = f.frame(f.phone, f.machine);
    phone.send(frame);
    expect(await current.next()).toEqual(frame as unknown as Frame);
    await phone.next("forwarded");
    current.socket.terminate();
    expect(await phone.next()).toEqual(presence(f.machine, false));
  });

  test("racing connections of one device leave exactly the last claim in charge", async () => {
    const f = fixture();
    const relays = [await f.relay(), await f.relay(), await f.relay()];
    const phone = await f.connect(relays[0]!, f.phone);
    const racing = await Promise.all(Array.from({ length: 12 }, (_, i) => f.connect(relays[i % 3]!, f.machine, { flow: false })));
    await until(() => racing.filter(peer => !peer.isClosed()).length === 1);
    await Bun.sleep(100);
    const winners = racing.filter(peer => !peer.isClosed());
    expect(winners).toHaveLength(1);
    const notices = phone.inbox.splice(0).map(message => message.online);
    expect(notices.at(-1)).toBe(true);
    expect(notices.every((online, i) => online === (i % 2 === 0))).toBe(true);
    const frame = f.frame(f.phone, f.machine);
    phone.send(frame);
    await phone.next("forwarded");
    await until(() => winners[0]!.inbox.some(message => message.t === "device_direct"));
  }, 20_000);

  test("a remote target that stops reading gives busy, and nothing is acknowledged that was not admitted", async () => {
    const f = fixture();
    // Kernel buffers take the first megabytes, so give the sender enough budget to get past them.
    const limits = { accountMessagesPerSecond: 20_000, messagesPerSecond: 40_000, accountBytesPerSecond: 200_000_000 };
    const [a, b] = [await f.relay({ limits }), await f.relay({ limits })];
    const phone = await f.connect(a, f.phone);
    const machine = await f.connect(b, f.machine);
    await phone.next("direct_presence");
    machine.socket.pause();
    const forwarded: unknown[] = [];
    let refused: Frame | undefined;
    for (let i = 0; i < 4000 && !refused; i++) {
      const frame = f.frame(f.phone, f.machine, "x".repeat(9000));
      phone.send(frame);
      const reply = await phone.next();
      expect(i ? reply.id : frame.cmd.id).toBe(frame.cmd.id);
      if (reply.t === "forwarded") forwarded.push(frame.cmd.id);
      else refused = reply;
    }
    expect(refused).toMatchObject({ v: 0, t: "error", code: "busy" });
    expect(refused!.retryAfterMs).toBeWithin(100, 5001);
    machine.socket.resume();
    await until(() => machine.inbox.length === forwarded.length);
    expect(machine.inbox.map(message => (message.cmd as { id: string }).id)).toEqual(forwarded as string[]);
  }, 60_000);

  test("the account connection limit holds across replicas", async () => {
    const f = fixture();
    const limits = { accountConnections: 2 };
    const [a, b] = [await f.relay({ limits }), await f.relay({ limits })];
    await f.connect(a, f.phone);
    await f.connect(b, f.machine);
    const extra = await f.connect(b, f.add("client"));
    expect(extra.welcome).toMatchObject({ code: "rate_limited" });
    expect(await extra.closed()).toEqual({ code: 1013, reason: "account connection limit" });
    const again = await f.connect(a, f.machine);
    expect(again.welcome.t).toBe("welcome");
  });

  test("the account message limit counts what other replicas admitted", async () => {
    const f = fixture();
    const limits = { accountMessagesPerSecond: 40 };
    const [a, b] = [await f.relay({ limits }), await f.relay({ limits })];
    const phone = await f.connect(a, f.phone);
    const machine = await f.connect(b, f.machine);
    // Each device alone stays below the limit. Together they send 60 a second.
    const refused = () => [phone, machine].flatMap(({ inbox }) => inbox.filter(message => message.code === "busy")).length;
    for (let i = 0; i < 180 && !refused(); i++) {
      phone.send(f.frame(f.phone, f.machine));
      machine.send(f.frame(f.machine, f.phone));
      await Bun.sleep(33);
    }
    expect(refused()).toBeGreaterThan(0);
  }, 20_000);

  test("a frame for an old generation or from a replaced sender is refused", async () => {
    const f = fixture();
    const relay = await f.relay();
    const answers: string[] = [];
    const rogue = await testCluster({ prefix: f.prefix, peer: (_from, body) => { answers.push(body); } });
    cleanup.push(() => rogue.close());
    const machine = await f.connect(relay, f.machine);
    const route = (await rogue.bus.read(f.account)).get(f.machine.device)!;
    await rogue.bus.claim(f.account, f.phone.device, JSON.stringify({ id: "first", role: "client" }));
    const gen = (await rogue.bus.read(f.account)).get(f.phone.device)!.gen;
    const newer = (await rogue.bus.claim(f.account, f.phone.device, JSON.stringify({ id: "second", role: "client" })))!.gen;
    const frame = f.frame(f.phone, f.machine);
    const deliver = (number: number, to: number, from: number) => rogue.send(route.instance,
      `${number} ${f.account} ${f.machine.device} ${to} ${f.phone.device} ${from}\n${JSON.stringify(frame)}`);
    await deliver(1, route.gen - 1, newer);
    await deliver(2, route.gen, gen);
    await deliver(3, route.gen, newer);
    await until(() => answers.length === 3);
    expect(answers).toEqual(["1 unavailable", "2 unavailable", "3 forwarded"]);
    expect(machine.inbox.filter(message => message.t === "device_direct")).toHaveLength(1);
  });

  test("no answer after a send closes the sender instead of inviting a replay", async () => {
    const f = fixture();
    const relay = await f.relay();
    const silent = await testCluster({ prefix: f.prefix, peer() {} });
    cleanup.push(() => silent.close());
    const phone = await f.connect(relay, f.phone);
    await silent.bus.claim(f.account, f.machine.device, JSON.stringify({ id: "silent", role: "machine" }));
    await phone.next("direct_presence");
    phone.send(f.frame(f.phone, f.machine));
    expect(await phone.closed()).toEqual({ code: 1013, reason: "backpressure" });
    expect(phone.inbox).toEqual([]);
    expect(relay.stats().bufferedBytes).toBe(0);
  }, 15_000);

  test("a partitioned replica closes its sockets before others take over its routes", async () => {
    const f = fixture();
    const proxy = await tcpProxy();
    cleanup.push(() => proxy.close());
    const a = await f.relay({ url: proxy.url }), b = await f.relay();
    const phone = await f.connect(b, f.phone);
    const machine = await f.connect(a, f.machine);
    await phone.next("direct_presence");
    proxy.freeze();
    const closed = await machine.closed();
    expect(closed.code).toBe(1012);
    expect(closed.reason).toMatch(/^going_away:\d{3,4}$/);
    expect(phone.inbox).toEqual([]); // The route was still registered.
    expect([await status(a, "/health"), await status(a, "/health/ready"), await status(a, "/health/live"), await status(a, "/ws")])
      .toEqual([503, 503, 200, 503]);
    expect(await phone.next()).toEqual(presence(f.machine, false));
    const moved = await f.connect(b, f.machine);
    expect(await phone.next()).toEqual(presence(f.machine, true));
    proxy.heal();
    await until(async () => await status(a, "/health/ready") === 200);
    await Bun.sleep(300);
    expect(moved.isClosed()).toBe(false);
    expect(phone.inbox).toEqual([]);
    const back = await f.connect(a, f.machine);
    expect(await moved.closed()).toEqual({ code: 4409, reason: "replaced" });
    const frame = f.frame(f.machine, f.phone);
    back.send(frame);
    await back.next("forwarded");
  }, 20_000);

  test("a short Redis outage keeps local routes and answers busy for remote ones", async () => {
    const f = fixture();
    const other = f.add("machine");
    const proxy = await tcpProxy();
    cleanup.push(() => proxy.close());
    const a = await f.relay({ url: proxy.url, memberTtlMs: 8000 }), b = await f.relay({ memberTtlMs: 8000 });
    const phone = await f.connect(a, f.phone);
    const local = await f.connect(a, f.machine);
    const remote = await f.connect(b, other);
    await phone.next("direct_presence");
    await phone.next("direct_presence");
    proxy.cut();
    await Bun.sleep(50);
    phone.send(f.frame(f.phone, f.machine));
    await phone.next("forwarded");
    await local.next("device_direct");
    phone.send(f.frame(f.phone, other));
    expect(await phone.next("error")).toMatchObject({ code: "busy" });
    expect(await status(a, "/health/ready")).toBe(200);
    proxy.heal();
    await until(async () => {
      phone.send(f.frame(f.phone, other));
      return (await phone.next()).t === "forwarded";
    });
    await until(() => remote.inbox.length > 0);
    expect([phone, local, remote].some(peer => peer.isClosed())).toBe(false);
  }, 20_000);

  test("routes come back without notices after Redis loses its data", async () => {
    const f = fixture();
    const [a, b] = [await f.relay({ memberTtlMs: 8000 }), await f.relay({ memberTtlMs: 8000 })];
    const phone = await f.connect(a, f.phone);
    const machine = await f.connect(b, f.machine);
    await phone.next("direct_presence");
    const admin = await testCluster({ prefix: f.prefix });
    cleanup.push(() => admin.close());
    await admin.link.call("DEL", ...await admin.link.call<string[]>("KEYS", `${f.prefix}*`));
    await until(async () => (await admin.bus.read(f.account)).size === 2);
    await Bun.sleep(3500); // Longer than the grace period for missing routes.
    expect(phone.inbox).toEqual([]);
    const frame = f.frame(f.phone, f.machine);
    phone.send(frame);
    await phone.next("forwarded");
    expect(await machine.next()).toEqual(frame as unknown as Frame);
    const next = await f.connect(a, f.machine);
    expect(next.welcome.t).toBe("welcome");
    expect(await machine.closed()).toEqual({ code: 4409, reason: "replaced" });
  }, 20_000);

  test("the routes of a killed process disappear and its devices reconnect elsewhere", async () => {
    const f = fixture();
    const directory = await import("node:fs/promises").then(fs => fs.mkdtemp("/tmp/bosun-relay-"));
    cleanup.push(() => Bun.$`rm -r ${directory}`.quiet());
    await Bun.write(`${directory}/keys.json`, JSON.stringify(Object.fromEntries([...f.keys].map(([kid, key]) => [kid, b64u(key)]))));
    await Bun.write(`${directory}/redis`, `${testRedisUrl}\n`);
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    const child = Bun.spawn([process.execPath, "--no-env-file", fileURLToPath(new URL("./main.ts", import.meta.url))], {
      env: { BOSUN_API_ORIGIN: issuer, BOSUN_LIVE_RELAY_ORIGIN: origin, BOSUN_RELAY_PUBLIC_KEYS_FILE: `${directory}/keys.json`,
        BOSUN_RELAY_REDIS_URL_FILE: `${directory}/redis`, BOSUN_RELAY_REDIS_PREFIX: f.prefix, PORT: String(port) },
      stdout: "inherit", stderr: "inherit",
    });
    cleanup.push(() => child.kill("SIGKILL"));
    await until(() => status({ port }, "/health/ready").then(code => code === 200, () => false));
    const b = await f.relay();
    const phone = await f.connect(b, f.phone);
    const machine = await f.connect({ port }, f.machine);
    await phone.next("direct_presence");
    phone.send(f.frame(f.phone, f.machine));
    await phone.next("forwarded");
    child.kill("SIGKILL");
    await machine.closed();
    // The killed process stays registered until its membership runs out.
    expect(await phone.next(undefined, 15_000)).toEqual(presence(f.machine, false));
    const moved = await f.connect(b, f.machine);
    expect(await phone.next()).toEqual(presence(f.machine, true));
    expect(moved.welcome.t).toBe("welcome");
  }, 30_000);

  test("scales from one to three replicas and back while frames keep flowing", async () => {
    const f = fixture();
    const first = await f.relay();
    let phone = await f.connect(first, f.phone), machine = await f.connect(first, f.machine);
    const exchange = async () => {
      phone.inbox.length = machine.inbox.length = 0;
      const frame = f.frame(f.phone, f.machine);
      phone.send(frame);
      await until(() => machine.inbox.some(message => message.t === "device_direct"));
      await until(() => phone.inbox.some(message => message.t === "forwarded"));
    };
    await exchange();
    const [second, third] = [await f.relay({ shutdownDelayMs: 300 }), await f.relay()];
    machine = await f.connect(second, f.machine);
    await exchange();
    phone = await f.connect(third, f.phone);
    await exchange();

    const stopping = second.stop();
    expect([await status(second, "/health/ready"), await status(second, "/health/live")]).toEqual([503, 200]);
    await exchange(); // Still serving during the delay.
    // The phone can hear that the machine went away before the machine sees its socket close.
    phone.inbox.length = 0;
    expect((await machine.closed()).code).toBe(1012);
    machine = await f.connect(third, f.machine);
    expect([await phone.next(), await phone.next()]).toEqual([presence(f.machine, false), presence(f.machine, true)]);
    await stopping;
    await exchange();

    phone = await f.connect(first, f.phone);
    await third.stop();
    machine = await f.connect(first, f.machine);
    await exchange();
    expect(first.stats().sockets).toBe(2);
  }, 30_000);

  test("a device that does not return after a drain goes offline", async () => {
    const f = fixture();
    const [a, b] = [await f.relay(), await f.relay()];
    const phone = await f.connect(b, f.phone);
    await f.connect(a, f.machine);
    await phone.next("direct_presence");
    await a.stop();
    expect(await phone.next()).toEqual(presence(f.machine, false));
  });
});
