// A browser and a desktop app open an account with hundreds of threads at the same time, with the limits of the oldest
// supported relay. Build the desktop example first with `cargo build -p bosun-client-core --examples` in apps/desktop.
import { afterEach, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { b64u } from "@bosun/protocol";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession } from "../../packages/client-core/src/index.ts";
import { accountWithThreads, OLD_LIMITS } from "./many-threads.fixture.ts";
import { hasRustDaemon } from "./rust-daemon/binary.ts";

const root = resolve(import.meta.dir, "../..");
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Fixture = Awaited<ReturnType<typeof accountWithThreads>>;

async function openBrowser(fx: Fixture, allowed: (connection: number) => boolean = () => true) {
  const keyStore = new MemoryDeviceKeyStore();
  await saveDeviceKeys(keyStore, fx.browser);
  const closed: number[] = [];
  const sockets: WebSocket[] = [];
  const session = new WebLiveSession({
    relayUrl: fx.url, accountId: fx.account, keyStore, localStore: new MemoryLocalStore(), allowInsecureLoopback: true,
    initialDeviceEntries: fx.list.entries,
    openSocket(url) {
      const socket = new WebSocket(url);
      socket.addEventListener("close", event => { closed.push(event.code); });
      sockets.push(socket);
      if (!allowed(sockets.length)) queueMicrotask(() => socket.close());
      return socket;
    },
  });
  cleanups.push(() => session.close());
  await session.start();
  await session.waitForAuth();
  const titled = () => session.threads().filter(thread => thread.title.startsWith("Thread ")).length;
  return { session, sockets, closed, titled };
}

async function until(predicate: () => boolean, timeoutMs: number, label: () => string) {
  for (const deadline = Date.now() + timeoutMs; !predicate(); await Bun.sleep(20)) {
    if (Date.now() > deadline) throw new Error(label());
  }
}

test.skipIf(!hasRustDaemon)("an account with more threads than one connection takes is complete, and shows what comes later", async () => {
  const count = 336;
  const fx = await accountWithThreads(cleanups, count, OLD_LIMITS);
  const program = process.env.BOSUN_DESKTOP_EXAMPLES ?? resolve(root, "apps/desktop/target/debug/examples");
  const desktop = Bun.spawn([join(program, "many_threads"), fx.url, fx.account, b64u(fx.desktop.sign.seed),
    b64u(fx.desktop.box.secretKey), String(count), join(fx.dir, "desktop")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  cleanups.push(() => desktop.kill());
  const said: unknown[] = [];
  void (async () => {
    let rest = "";
    for await (const chunk of desktop.stdout.pipeThrough(new TextDecoderStream() as never) as unknown as AsyncIterable<string>) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      said.push(...lines.map(line => JSON.parse(line)));
    }
  })();
  const { session, closed, titled } = await openBrowser(fx);
  await until(() => titled() === count && !session.threadsLoading(), 45_000, () => `the browser shows ${titled()} threads, closed ${closed}`);
  await until(() => said.length === 1, 30_000, () => "the app is not ready");
  expect(said).toEqual([{ lost: 0, titled: count }]);

  // Neither the oldest thread nor a new one had a place on the first connection.
  const machine = await fx.machineWrites();
  await machine.approval(0);
  const added = await machine.thread();
  await machine.approval(count);
  const waits = (thread: string) => session.thread(thread)?.summary.waiting.includes("approval") === true;
  await until(() => waits(fx.threads[0]!) && waits(added), 5_000, () => `the browser has ${session.threads().length} threads`);
  await until(() => said.some(line => Bun.deepEquals(line, { waiting: 2, threads: count + 1 })), 5_000, () => JSON.stringify(said));
  expect(closed).toEqual([]);

  // A name that the person gives reaches the relay on the connection of that thread.
  await session.setThreadTitle(fx.threads[0]!, "Renamed");
  const other = await openBrowser(fx);
  await until(() => other.session.thread(fx.threads[0]!)?.summary.title === "Renamed", 45_000, () => "not renamed");
}, 180_000);

test("threads on a further connection come back after that connection was lost", async () => {
  const fx = await accountWithThreads(cleanups, 60, { ...OLD_LIMITS, maxSubscriptions: 50 });
  const { session, sockets, titled } = await openBrowser(fx);
  await until(() => titled() === 60 && !session.threadsLoading(), 30_000, () => `${titled()} threads`);
  expect(sockets).toHaveLength(2);
  sockets[1]!.close();
  const machine = await fx.machineWrites();
  await machine.approval(0);
  await until(() => session.thread(fx.threads[0]!)?.summary.waiting.length === 1, 10_000, () => "the approval did not come");
}, 60_000);

test("without a further connection the newest threads are shown, and an older one once it is opened", async () => {
  const fx = await accountWithThreads(cleanups, 60, { ...OLD_LIMITS, maxSubscriptions: 50 });
  const { session, titled } = await openBrowser(fx, count => count === 1);
  // Some subscriptions stay free for the threads that the user opens.
  await until(() => titled() === 26, 30_000, () => `${titled()} threads`);
  expect(session.threadsLoading()).toBe(true);
  expect(session.thread(fx.threads.at(-1)!)?.summary.title).toBe("Thread 59");
  expect(session.thread(fx.threads[0]!)).toBeUndefined();
  session.threadOpened(fx.threads[0]!);
  await until(() => session.thread(fx.threads[0]!)?.summary.title === "Thread 0", 10_000, () => "not shown");
}, 60_000);
