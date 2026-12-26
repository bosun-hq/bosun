// A browser and a desktop app open an account with hundreds of threads at the same time, with the limits of the oldest
// supported relay. Build the desktop example first with `cargo build -p bosun-client-core --examples` in apps/desktop.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  accountKey, addEntry, buildGrant, commitThreadKey, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  keyActiveEntry, newKey, newThread, type DeviceIdentity,
} from "@bosun/identity";
import { b64u, buildRecord, genesisHash, relayAuthResponse } from "@bosun/protocol";
import { sessionCookie, testAccountAuth, webRequests } from "../../apps/api/src/access-fixture.ts";
import { InProcessActorHost, type ActorHost } from "../../apps/api/src/actor.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession } from "../../packages/client-core/src/index.ts";
import { hasRustDaemon } from "./rust-daemon/binary.ts";

const root = resolve(import.meta.dir, "../..");
const actors = new InProcessActorHost();
/** A database on another computer answers later than the one in this process. */
const slowDatabase: ActorHost = { run: (key, work) => actors.run(key, async () => { await Bun.sleep(5); return work(); }) };
const OLD_LIMITS = { maxPendingMessages: 32, maxSubscriptions: 256, actors: slowDatabase };

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Message = Record<string, unknown>;

async function connect(url: string, account: string, device: DeviceIdentity) {
  const ws = new WebSocket(url);
  const inbox: Message[] = [];
  ws.onmessage = ({ data }) => { inbox.push(JSON.parse(String(data))); };
  await new Promise<void>((done, fail) => { ws.onopen = () => done(); ws.onerror = () => fail(new Error("no connection")); });
  const take = async (type: string) => {
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await Bun.sleep(1)) {
      const index = inbox.findIndex(message => message.t === type);
      if (index >= 0) return inbox.splice(index, 1)[0]!;
    }
    throw new Error(`no ${type}: ${JSON.stringify(inbox.slice(0, 3))}`);
  };
  const ask = (message: object, answer: string) => { ws.send(JSON.stringify(message)); return take(answer); };
  const challenge = await ask({ v: 0, t: "hello", mode: "device", account, device: device.device }, "challenge");
  await ask(relayAuthResponse(challenge, url, account, device.device, device.sign.seed, "device"), "welcome");
  return { ask, close: () => ws.close() };
}

/** An account with a browser, a desktop app, and a machine that wrote `count` threads. */
async function accountWithThreads(count: number, limits: Partial<Parameters<typeof startRelay>[0]>) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-many-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const auth = testAccountAuth("open");
  const options = { dbPath: join(dir, "relay.sqlite"), accountAuth: auth.options };
  const generous = { messagesPerSecond: 1e6, messageBurst: 1e6, accountMessagesPerSecond: 1e6, accountMessageBurst: 1e6 };
  const setup = startRelay({ ...options, ...generous });
  const request = webRequests(setup);
  const email = "many-threads@example.test";
  await request("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const signIn = await request("/api/auth/sign-in/email-otp", { email, otp: auth.sent.get(email) });
  const { keys } = createAccount();
  const [browser, desktop, machine] = [createDevice("client"), createDevice("client"), createDevice("machine")];
  const genesis = genesisEntry(keys, joinRequest(browser, keys.account), Date.now());
  const list = DeviceList.verify([genesis], { account: keys.account });
  expect((await request("/v0/accounts", genesis, { headers: { cookie: sessionCookie(signIn) } })).status).toBe(201);
  const url = `ws://127.0.0.1:${setup.port}/ws`;
  const admin = await connect(url, keys.account, browser);
  const append = async (entry: object) => { list.append(entry); await admin.ask(entry, "dev_appended"); };
  for (const device of [desktop, machine]) await append(addEntry(list, deviceSigner(browser), joinRequest(device, keys.account), Date.now()));
  const material = accountKey({ list, author: browser, at: Date.now() });
  await append(material.entry);
  for (const grant of material.grants) await admin.ask(grant, "granted");
  await append(keyActiveEntry(list, deviceSigner(browser), material.material.key, Date.now()));
  admin.close();

  const writer = await connect(url, keys.account, machine);
  const threads: string[] = [];
  for (let n = 0; n < count; n++) {
    const thread = newThread(keys.account, machine.device);
    const key = newKey(thread.thread);
    const committed = commitThreadKey(key, thread, machine);
    for (const to of [machine, browser, desktop]) {
      await writer.ask(buildGrant(committed, { id: to.device, box: to.box.publicKey }, machine, list), "granted");
    }
    await writer.ask(buildRecord({
      thread: thread.thread, epoch: 0, seq: 1, prev: genesisHash(), threadKey: { id: key.key, key: key.secret },
      writer: { deviceId: machine.device, signingSeed: machine.sign.seed },
      body: {
        item: "itm_thread", kind: "thread", status: "completed", ts: Date.now(),
        data: { title: `Thread ${n}`, machine: machine.device, runtime: "codex", mode: "read_only", model: "m", project: { id: "prj_1", name: "p", path: "/p" } },
      },
    }).envelope, "appended");
    threads.push(thread.thread);
  }
  writer.close();
  await setup.stop();
  const relay = startRelay({ ...options, ...limits });
  cleanups.push(() => relay.stop());
  return { dir, relay, url: `ws://127.0.0.1:${relay.port}/ws`, account: keys.account, browser, desktop, threads, list };
}

type Fixture = Awaited<ReturnType<typeof accountWithThreads>>;

async function openBrowser(fx: Fixture) {
  const keyStore = new MemoryDeviceKeyStore();
  await saveDeviceKeys(keyStore, fx.browser);
  const closed: number[] = [];
  const session = new WebLiveSession({
    relayUrl: fx.url, accountId: fx.account, keyStore, localStore: new MemoryLocalStore(), allowInsecureLoopback: true,
    initialDeviceEntries: fx.list.entries,
    openSocket(url) {
      const socket = new WebSocket(url);
      socket.addEventListener("close", event => { closed.push(event.code); });
      return socket;
    },
  });
  cleanups.push(() => session.close());
  await session.start();
  await session.waitForAuth();
  const titled = () => session.threads().filter(thread => thread.title.startsWith("Thread ")).length;
  return { session, closed, titled };
}

async function until(predicate: () => boolean, timeoutMs: number, label: () => string) {
  for (const deadline = Date.now() + timeoutMs; !predicate(); await Bun.sleep(20)) {
    if (Date.now() > deadline) throw new Error(label());
  }
}

test.skipIf(!hasRustDaemon)("a browser and a desktop app open an account with 200 threads without losing the connection", async () => {
  const fx = await accountWithThreads(200, OLD_LIMITS);
  const program = process.env.BOSUN_DESKTOP_EXAMPLES ?? resolve(root, "apps/desktop/target/debug/examples");
  const desktop = Bun.spawn([join(program, "many_threads"), fx.url, fx.account, b64u(fx.desktop.sign.seed),
    b64u(fx.desktop.box.secretKey), String(fx.threads.length), join(fx.dir, "desktop")], { stdout: "pipe", stderr: "inherit" });
  const browser = await openBrowser(fx);
  await until(() => browser.titled() === 200, 30_000, () => `the browser shows ${browser.titled()} threads, closed ${browser.closed}`);
  expect(browser.closed).toEqual([]);
  expect(JSON.parse(await new Response(desktop.stdout).text())).toEqual({ lost: 0, titled: 200 });
}, 90_000);

test("a relay with too few subscriptions shows the newest threads, and an older one once it is opened", async () => {
  const fx = await accountWithThreads(60, { ...OLD_LIMITS, maxSubscriptions: 50 });
  const { session, closed, titled } = await openBrowser(fx);
  // Some subscriptions stay free for the threads that the user opens.
  await until(() => titled() === 26 && !session.threadsLoading(), 30_000, () => `${titled()} threads`);
  expect(session.thread(fx.threads.at(-1)!)?.summary.title).toBe("Thread 59");
  expect(session.thread(fx.threads[0]!)).toBeUndefined();
  session.threadOpened(fx.threads[0]!);
  await until(() => session.thread(fx.threads[0]!)?.summary.title === "Thread 0", 10_000, () => "not shown");
  expect(closed).toEqual([]);
}, 60_000);
