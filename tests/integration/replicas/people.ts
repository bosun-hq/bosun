// The production web client and machine daemon on the replicas, each asking the balancer for a replica of its own.
import { type DeviceIdentity, LiveRelayConnection } from "@bosun/identity";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { ed25519Sign } from "@bosun/crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { FakeRuntimeAdapter } from "../../../apps/bosund/src/adapters/fake.ts";
import { Bosund } from "../../../apps/bosund/src/bosund.ts";
import { bosunPaths } from "../../../apps/bosund/src/config.ts";
import { SqliteEventLog } from "../../../apps/bosund/src/eventlog.ts";
import { loadMachineKey, MachineIdentity } from "../../../apps/bosund/src/identity.ts";
import type { DiscoveryInventory } from "../../../apps/bosund/src/inventory/discovery.ts";
import { joinMachine } from "../../../apps/bosund/src/join.ts";
import { addProject, FileProjectRegistry, projectsPath } from "../../../apps/bosund/src/projects/index.ts";
import { DaemonStore } from "../../../apps/bosund/src/store.ts";
import { loadDeviceKeys } from "../../../packages/client-core/src/index.ts";
import { createSignedInWebSession } from "../web-session.ts";
import { browser, type ReplicaCluster, socketTo, until } from "./harness.ts";

/** Which replica new connections of one device ask for. Undefined takes whatever the balancer gives. */
export type Route = { replica?: string };

const inventory: DiscoveryInventory = {
  async refreshRuntimes() { return []; },
  inventory: () => [], rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "fixture",
};

export async function signInOnTheWeb(cluster: ReplicaCluster, email: string, route: Route) {
  const page = browser("http://localhost:5173");
  const signedIn = await createSignedInWebSession(cluster.api.port, email, cluster.providers.codes, {
    send: (input, init) => page.fetch(input, init, route.replica),
    openSocket: url => socketTo(route.replica)(url),
  });
  return { ...signedIn, page, keys: () => loadDeviceKeys(signedIn.keyStore, true) };
}

export type WebPerson = Awaited<ReturnType<typeof signInOnTheWeb>>;

/** Runs the one-time invitation: the web page holds it on its replica, the machine answers on `route`. */
export async function pairMachine(cluster: ReplicaCluster, { session }: WebPerson, route: Route) {
  const home = mkdtempSync(joinPath(realpathSync(tmpdir()), "bosun-replica-machine-"));
  const paths = bosunPaths(home);
  const invite = await session.inviteMachine();
  const join = (locator: string, at = paths) => joinMachine({
    paths: at, env: { HOME: at.home, BOSUN_HOME: at.home }, platform: "linux", wordsOnly: false,
    invite: locator, relayOverride: invite.relayOrigin, confirm: async () => true, out() {}, err() {},
  });
  cluster.api.prefer(route.replica);
  try {
    const joined = join(invite.locator);
    const candidate = await (await invite.compare()).confirm(true);
    const paired = await candidate!.confirm();
    await joined;
    return { home, device: paired.device, locator: invite.locator, join };
  } finally { cluster.api.prefer(); }
}

/** The machine's daemon, with the scripted runtime in place of a real coding agent. */
export async function startDaemon(cluster: ReplicaCluster, home: string, account: string, route: Route) {
  const paths = bosunPaths(home);
  await addProject(paths, home, "prj_test");
  const store = new DaemonStore(new SqliteEventLog(paths.stateDb));
  const logs: string[] = [];
  const adapters: FakeRuntimeAdapter[] = [];
  const revoked: boolean[] = [];
  const bosund = new Bosund({
    home, store, identity: new MachineIdentity(await loadMachineKey(paths), account, store.log.db),
    projects: new FileProjectRegistry(projectsPath(paths)),
    async openAdapter(_info, config) {
      const adapter = await FakeRuntimeAdapter.open(config);
      adapters.push(adapter);
      return adapter;
    },
    relay: { url: cluster.api.ws + "/ws", liveRelayUrl: cluster.relay.ws,
      openSocket(url) {
        const socket = socketTo(route.replica)(url);
        socket.addEventListener("close", ({ code, reason }) => { logs.push(`socket closed ${code} ${reason}`); });
        return socket;
      } },
    relayBackoff: { minDelayMs: 100, maxDelayMs: 1000 },
    discovery: { name: "Test Mac", inventory }, log: line => logs.push(line),
    onEnrollmentRevoked: verified => { revoked.push(verified); },
  });
  await bosund.start();
  return { bosund, store, logs, adapters, revoked, async stop() { await bosund.stop(revoked.length > 0, revoked.length > 0); store.close(); } };
}

/** A web page and a paired Mac daemon. Changing a route's replica moves the next connection. */
export async function webAndMachine(cluster: ReplicaCluster, web: Route, machine: Route) {
  const person = await signInOnTheWeb(cluster, `${crypto.randomUUID()}@example.test`, web);
  const work: (() => unknown)[] = [() => person.session.close()];
  const close = async () => { for (const step of work.splice(0).reverse()) await step(); };
  try {
    const paired = await pairMachine(cluster, person, machine);
    work.push(() => rmSync(paired.home, { recursive: true, force: true }));
    const started = await startDaemon(cluster, paired.home, person.accountId, machine);
    let stopped = false;
    const daemon = { ...started, async stop() { if (!stopped) { stopped = true; await started.stop(); } } };
    work.push(daemon.stop);
    const row = () => person.session.machines().find(entry => entry.id === paired.device);
    await until(() => row()?.online && row()?.projects.length, 15_000, "the machine online with its project");
    const items = (thread: string) => person.session.thread(thread)?.items ?? [];
    return {
      ...person, paired, daemon, row, items, close,
      machineKeys: () => loadMachineKey(bosunPaths(paired.home)),
      /** Every finished answer the page shows, in its order. */
      answers: (thread: string) => items(thread).flatMap(item => item.kind === "assistant" && !item.streaming ? [item.md] : []),
      create: (text: string) => person.session.createThread({
        machineId: paired.device, projectId: "prj_test", runtimeId: "codex", workspaceMode: "main", permissionMode: "approval_required", text,
      }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export type WebAndMachine = Awaited<ReturnType<typeof webAndMachine>>;

/**
 * The page refuses a message while it is offline, and the machine while a turn runs, and both tell the person. This is
 * the person who tries again. Neither kept the message.
 */
export async function sendUntilTaken({ session }: Pick<WebAndMachine, "session">, thread: string, text: string) {
  for (;;) {
    try { return await session.sendMessage(thread, text); }
    catch (error) {
      if (!["offline", "busy"].includes((error as { code?: string }).code ?? "")) throw error;
      await Bun.sleep(50);
    }
  }
}

/** Sends numbered messages one after the other until told to finish, then checks that each was answered once, in order. */
export function keepSending(both: WebAndMachine, thread: string) {
  const before = both.answers(thread).length;
  let sending = true;
  let sent = 0;
  const done = (async () => {
    while (sending) {
      await sendUntilTaken(both, thread, `message ${sent++}`);
      await Bun.sleep(50);
    }
  })();
  done.catch(() => {});
  return {
    async finish() {
      sending = false;
      await done;
      const answers = () => both.answers(thread).slice(before);
      const expected = Array.from({ length: sent }, (_, i) => `echo: message ${i}`);
      await until(() => answers().length >= sent, 20_000, `${sent} answers`).catch((error: Error) => {
        const missing = expected.filter(answer => !answers().includes(answer));
        throw new Error(`${error.message}. Missing: ${missing}. The machine has ${both.daemon.store.items(thread, "assistant_message").length}`);
      });
      if (answers().join("\n") !== expected.join("\n")) throw new Error(`Expected ${sent} answers in order, got: ${answers()}`);
      return sent;
    },
  };
}

type Message = Record<string, unknown> & { t: string };

/** One authenticated device connection at protocol level. */
export async function connectDevice(cluster: ReplicaCluster, account: string, device: DeviceIdentity, replica?: string) {
  const url = cluster.api.ws + "/ws";
  const socket = socketTo(replica)(url);
  const inbox: Message[] = [];
  let closed: { code: number; reason: string } | undefined;
  socket.onmessage = ({ data }) => { inbox.push(JSON.parse(String(data)) as Message); };
  socket.onclose = ({ code, reason }) => { closed = { code, reason }; };
  const opened = Promise.withResolvers<void>();
  socket.onopen = () => opened.resolve();
  socket.onerror = () => opened.reject(new Error("Connection failed"));
  await opened.promise;
  const send = (message: object) => socket.send(JSON.stringify(message));
  const take = async (matches: string | ((message: Message) => boolean), ms = 10_000) => {
    const find = () => inbox.findIndex(message => typeof matches === "string" ? message.t === matches : matches(message));
    await until(() => find() >= 0 || closed, ms, `${matches} in ${inbox.map(message => message.t)}`);
    const at = find();
    if (at < 0) throw new Error(`Closed with ${closed!.code} ${closed!.reason}`);
    return inbox.splice(at, 1)[0]!;
  };
  send({ v: 0, t: "hello", mode: "device", account, device: device.device, relayTransportVersion: 1 });
  send(relayAuthResponse(await take("challenge"), url, account, device.device, device.sign.seed, "device"));
  const welcome = await take("welcome");
  return { socket, inbox, send, take, welcome, closed: () => closed, close: () => socket.close() };
}
export type DeviceConnection = Awaited<ReturnType<typeof connectDevice>>;

/** The production client of the separate live relay, with its access token from the API. */
export function connectLive(cluster: ReplicaCluster, account: string, device: DeviceIdentity, api: DeviceConnection, route: Route = {}) {
  const inbox: Message[] = [];
  const peers = new Map<string, boolean>();
  let stopped = false;
  const live = new LiveRelayConnection({
    origin: cluster.relay.ws, account, device: device.device,
    sign: digest => b64u(ed25519Sign(device.sign.seed, digest)),
    ready: () => !stopped,
    requestToken() {
      if (api.closed()) return false;
      api.send({ v: 0, t: "relay_token_request" });
      void api.take("relay_token").then(message => live.receiveToken(message), () => {});
      return true;
    },
    onState() {},
    onPeer: (peer, online) => { peers.set(peer, online); },
    onMessage: message => { inbox.push(message); },
    openSocket: url => socketTo(route.replica)(url),
  });
  live.start();
  return { live, inbox, peers, stop() { stopped = true; live.stop(); } };
}
