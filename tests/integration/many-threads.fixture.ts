// An account whose machine wrote many threads, at a relay with the limits of the oldest supported one.
import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, addEntry, buildGrant, commitThreadKey, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest,
  keyActiveEntry, newKey, newThread, type DeviceIdentity,
} from "@bosun/identity";
import { buildRecord, genesisHash, relayAuthResponse } from "@bosun/protocol";
import { sessionCookie, testAccountAuth, webRequests } from "../../apps/api/src/access-fixture.ts";
import { InProcessActorHost, type ActorHost } from "../../apps/api/src/actor.ts";
import { startRelay } from "../../apps/api/src/server.ts";

const actors = new InProcessActorHost();
/** A database on another computer answers later than the one in this process. */
const slowDatabase: ActorHost = { run: (key, work) => actors.run(key, async () => { await Bun.sleep(5); return work(); }) };
export const OLD_LIMITS = { maxPendingMessages: 32, maxSubscriptions: 256, actors: slowDatabase };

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
export async function accountWithThreads(cleanups: (() => unknown)[], count: number, limits: Partial<Parameters<typeof startRelay>[0]>, { port = 0, keysPerThread = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-many-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const auth = testAccountAuth("open");
  if (port) auth.options.origin = `http://127.0.0.1:${port}`;
  const options = { hostname: "127.0.0.1", port, dbPath: join(dir, "relay.sqlite"), accountAuth: auth.options };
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

  type Writer = Awaited<ReturnType<typeof connect>>;
  const written: { thread: string; key: ReturnType<typeof newKey>; seq: number; prev: Uint8Array }[] = [];
  const appendTo = async (writer: Writer, to: (typeof written)[number], body: object) => {
    const record = buildRecord({
      thread: to.thread, epoch: 0, seq: to.seq + 1, prev: to.prev, threadKey: { id: to.key.key, key: to.key.secret },
      writer: { deviceId: machine.device, signingSeed: machine.sign.seed }, body: { ts: Date.now(), ...body } as never,
    });
    await writer.ask(record.envelope, "appended");
    to.seq++;
    to.prev = record.hash;
  };
  const writeThread = async (writer: Writer) => {
    const thread = newThread(keys.account, machine.device);
    const key = newKey(thread.thread);
    // Each device that leaves an account gives its threads another key.
    const later = Array.from({ length: keysPerThread - 1 }, (_, i) => newKey(thread.thread, { key: `k${i + 2}`, fromEpoch: i + 1 }));
    for (const material of [key, ...later]) {
      const committed = commitThreadKey(material, thread, machine);
      for (const to of [machine, browser, desktop]) {
        await writer.ask(buildGrant(committed, { id: to.device, box: to.box.publicKey }, machine, list), "granted");
      }
    }
    const entry = { thread: thread.thread, key, seq: 0, prev: genesisHash() };
    await appendTo(writer, entry, {
      item: "itm_thread", kind: "thread", status: "completed",
      data: {
        title: `Thread ${written.length}`, machine: machine.device, runtime: "codex", mode: "read_only", model: "m",
        project: { id: "prj_1", name: "p", path: "/p" },
      },
    });
    written.push(entry);
    return entry.thread;
  };
  const writer = await connect(url, keys.account, machine);
  const threads: string[] = [];
  for (let n = 0; n < count; n++) threads.push(await writeThread(writer));
  writer.close();
  await setup.stop();
  const relay = startRelay({ ...options, ...limits });
  cleanups.push(() => relay.stop());
  /** The machine writes another thread, and asks the person something in the thread at `index`. */
  const machineWrites = async () => {
    const writer = await connect(url.replace(String(setup.port), String(relay.port)), keys.account, machine);
    cleanups.push(() => writer.close());
    return {
      thread: () => writeThread(writer),
      approval: (index: number) => appendTo(writer, written[index]!, {
        item: `itm_ask_${index}`, kind: "approval_request", status: "waiting",
        data: { request: `req_${index}`, bind: "b", type: "command", command: "make" },
      }),
    };
  };
  return { machineWrites, dir, relay, auth, email, url: `ws://127.0.0.1:${relay.port}/ws`, account: keys.account, browser, desktop, threads, list };
}
