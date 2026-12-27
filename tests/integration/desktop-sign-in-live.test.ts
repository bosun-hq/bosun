import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDevice, runPairJoiner, WebSocketRendezvous, type DeviceIdentity } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import {
  answerReplacement,
  changeDrafts,
  DesktopBridgeDataSource,
  loadDrafts,
  MemoryDeviceKeyStore,
  MemoryLocalStore,
  MemoryRecoverySyncStore,
  prepareAccountLocalStore,
  saveDeviceKeys,
  WebAccountClient,
  WebLiveSession,
  type BosunDataSource,
  type FetchLike,
} from "../../packages/client-core/src/index.ts";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { accountWithThreads, OLD_LIMITS } from "./many-threads.fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const PROBE_BIN = process.env.BOSUN_DESKTOP_PROBE_BIN ?? join(REPO_ROOT, "apps/desktop/target/debug/examples/desktop_sync_probe");
const BOSUND_BIN = process.env.BOSUND_RUST_BIN ?? join(REPO_ROOT, "crates/bosund/target/debug/bosund");

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(30);
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

let relay: ReturnType<typeof startRelay>;
let auth: ReturnType<typeof testAccountAuth>;
let origin: string;
let wsUrl: string;
let cleanup: (() => unknown)[];

beforeEach(async () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  origin = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws`;
  auth = testAccountAuth("open");
  auth.options.origin = origin;
  relay = startRelay({ hostname: "127.0.0.1", port, dbPath: ":memory:", accountAuth: auth.options });
  await relay.ready;
  cleanup = [];
});
afterEach(async () => {
  for (const undo of cleanup.reverse()) await undo();
  await relay.stop();
});

/** One browser: its cookies, and its session with the account service. */
function browser(): { client: WebAccountClient; fetchImpl: FetchLike } {
  const cookies = new Map<string, string>();
  const fetchImpl: FetchLike = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Origin", origin);
    if (cookies.size) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const resp = await fetch(input, { ...init, headers });
    for (const line of resp.headers.getSetCookie()) {
      const [name, ...value] = line.split(";")[0]!.split("=");
      cookies.set(name!, value.join("="));
    }
    return resp;
  };
  return { client: new WebAccountClient({ relayUrl: wsUrl, allowInsecureLoopback: true, fetchImpl }), fetchImpl };
}

async function signIn(client: WebAccountClient, email: string) {
  await client.sendEmailOtp(email);
  return client.verifyEmailOtp(email, auth.sent.get(email)!);
}

/** A web client that stays open. `sockets` are all it opened, the live one first. */
async function openSession(account: string, device: DeviceIdentity, entries: readonly unknown[]) {
  const [keyStore, localStore] = [new MemoryDeviceKeyStore(), new MemoryLocalStore()];
  await saveDeviceKeys(keyStore, device);
  await prepareAccountLocalStore(localStore, account);
  const sockets: WebSocket[] = [];
  const live = new WebLiveSession({
    relayUrl: wsUrl,
    accountId: account,
    keyStore,
    localStore,
    allowInsecureLoopback: true,
    requireExistingKeys: true,
    initialDeviceEntries: entries,
    openSocket: url => {
      const socket = new WebSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  cleanup.push(() => live.close());
  await live.start();
  await live.waitForAuth(10_000);
  return { live, sockets };
}

async function firstDevice(email: string) {
  const { client } = browser();
  expect((await signIn(client, email)).accountId).toBeNull();
  const enrolled = await client.completeFirstDeviceDirectly({ recoverySync: new MemoryRecoverySyncStore(), loginIdentity: email, expectedAccountId: null });
  return { account: enrolled.accountId, device: enrolled.device, ...(await openSession(enrolled.accountId, enrolled.device, enrolled.list.entries)) };
}

const active = (live: WebLiveSession) => live.devices().filter(d => d.revokedAt === undefined).map(d => d.device).sort();

/** Announces `announced`, and answers in the room as `device`. */
async function joinAs(fetchImpl: FetchLike, account: string, device: DeviceIdentity, announced: string, inContext = announced) {
  const rv = crypto.getRandomValues(new Uint8Array(16));
  const signal = AbortSignal.timeout(8_000);
  const link = await new WebSocketRendezvous(wsUrl).open(b64u(rv), signal, { proto: 1 });
  const body = { v: 0, t: "join_announce", rv: b64u(rv), device: announced, role: "client", expiresAt: link.expiresAt };
  const posted = await fetchImpl(`${origin}/v0/join-announcements`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const joined = runPairJoiner({
    mode: { kind: "sas", rv, relay: wsUrl, account, joiner: inContext, expiresAt: link.expiresAt },
    link,
    signal,
    device,
    name: "x",
    platform: "web",
    claimInvitation: () => true,
    onSas: () => {},
    compareSas: () => true,
    fetchList: async () => {
      throw new Error("must not get this far");
    },
    persist: async () => {},
  }).finally(() => link.close());
  return { status: posted.status, joined, body };
}

describe("signing in is the only step", () => {
  test("an online web client adds a new browser by itself, removes it on request, and never lets the removed one back", async () => {
    const email = "handover-web@example.test";
    const a = await firstDevice(email);
    const b = browser();
    expect(await signIn(b.client, email)).toMatchObject({ accountId: a.account, sponsorOnline: true });

    const device = createDevice("client");
    const joining = await b.client.startSecondaryPairing({ accountId: a.account, device, deviceName: "Firefox", platform: "Linux" });
    const result = await joining.waitForCompletion();
    await waitFor(() => active(a.live).includes(device.device));
    // Signing in again with the kept keys adds nothing.
    const entries = result.list.entries.length;
    const again = await (await b.client.startSecondaryPairing({ accountId: a.account, device })).waitForCompletion();
    expect(again.list.entries).toHaveLength(entries);
    const second = await openSession(a.account, device, again.list.entries);
    expect(active(second.live)).toEqual([a.device.device, device.device].sort());

    await a.live.removeDevice(device.device);
    expect(active(a.live)).toEqual([a.device.device]);
    // The other side is out, and the account has a new key that it did not get.
    await waitFor(() => second.live.connection() !== "connected");
    const { fetchImpl } = b;
    const back = await joinAs(fetchImpl, a.account, device, device.device);
    if (back.status === 204) await expect(back.joined).rejects.toThrow();
    else await back.joined.catch(() => {});
    expect(active(a.live)).toEqual([a.device.device]);

    // A new identity of the same browser may come in again, and gets the new key.
    const fresh = await (await b.client.startSecondaryPairing({ accountId: a.account })).waitForCompletion();
    expect(fresh.list.activeAccountKey).toBe("k2");
    // The person can never lock themselves out from here.
    await a.live.removeDevice(a.device.device);
    expect(active(a.live)).toContain(a.device.device);
  }, 60_000);

  test("a forged device, another account's room and repeated, expired or excessive announcements get nothing", async () => {
    const a = await firstDevice("handover-victim@example.test");
    const attacker = browser();
    await signIn(attacker.client, "handover-victim@example.test");
    const [announced, other] = [createDevice("client"), createDevice("client")];
    const before = active(a.live);

    // Announced as one device, in the room as another, whether or not it admits so in the handshake.
    for (const inContext of [other.device, announced.device]) {
      const forged = await joinAs(attacker.fetchImpl, a.account, other, announced.device, inContext);
      expect(forged.status).toBe(204);
      await expect(forged.joined).rejects.toThrow();
    }
    expect(active(a.live)).toEqual(before);

    // From here on the relay itself is dishonest: it repeats and makes up announcements.
    const inject = async (message: object) => {
      const opened = a.sockets.length;
      a.sockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
      await Bun.sleep(300);
      return a.sockets.length - opened;
    };
    const announce = (over: object = {}) => ({
      v: 0, t: "join_announce", rv: b64u(crypto.getRandomValues(new Uint8Array(16))), device: other.device, role: "client",
      expiresAt: Date.now() + 200_000, ...over,
    });
    expect(await inject(announce({ expiresAt: Date.now() - 1 }))).toBe(0);
    expect(await inject(announce({ expiresAt: Date.now() + 3_600_000 }))).toBe(0);
    expect(await inject(announce({ device: a.device.device }))).toBe(0);
    expect(await inject(announce({ device: "dev_forged" }))).toBe(0);
    expect(await inject(announce({ role: "admin" }))).toBe(0);

    // A room that someone opened for their own account.
    const own = await firstDevice("handover-attacker@example.test");
    const stray = browser();
    await signIn(stray.client, "handover-attacker@example.test");
    own.live.close();
    await waitFor(async () => !(await stray.client.lookupAccount()).sponsorOnline);
    const rv = crypto.getRandomValues(new Uint8Array(16));
    const link = await new WebSocketRendezvous(wsUrl).open(b64u(rv), AbortSignal.timeout(8_000), { proto: 1 });
    const room = announce({ rv: b64u(rv) });
    const joined = runPairJoiner({
      mode: { kind: "sas", rv, relay: wsUrl, account: own.account, joiner: other.device, expiresAt: link.expiresAt },
      link, signal: AbortSignal.timeout(8_000), device: other, name: "x", platform: "web",
      claimInvitation: () => true, onSas: () => {}, compareSas: () => true,
      fetchList: async () => { throw new Error("must not get this far"); },
      persist: async () => {},
    });
    joined.catch(() => {});
    expect(await inject(room)).toBeGreaterThan(0);
    await expect(joined).rejects.toThrow();
    link.close();
    expect(active(a.live)).toEqual(before);

    // The same room again, then more rooms than an hour allows: two forged ones and this one count.
    expect(await inject(room)).toBe(0);
    expect(await inject(announce())).toBeGreaterThan(0);
    expect(await inject(announce())).toBeGreaterThan(0);
    expect(await inject(announce())).toBe(0);
    expect(active(a.live)).toEqual(before);
  }, 60_000);

  /** A computer with the app and its daemon. */
  const computer = () => {
    const root = mkdtempSync(join(tmpdir(), "bosun-handover-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const [home, run, dist, bin, codex] = ["home", "run", "dist", "bin", ".codex"].map(name => join(root, name)) as [string, string, string, string, string];
    for (const dir of [home, run, dist, bin, codex]) Bun.spawnSync(["mkdir", "-m", "700", dir]);
    writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");
    writeFileSync(join(root, "cred.key"), new Uint8Array(32).fill(7), { mode: 0o600 });
    writeFileSync(join(codex, "auth.json"), "{}");
    // As in the installed app, where the daemon finds the app beside it.
    const daemonBin = join(root, "bosun");
    copyFileSync(BOSUND_BIN, daemonBin);
    symlinkSync(PROBE_BIN, join(root, "bosun-desktop"));
    symlinkSync(join(import.meta.dir, "rust-daemon.fixture.ts"), join(bin, "codex"));
    const daemons = () => Bun.spawnSync(["pgrep", "-f", `${daemonBin} daemon`]).stdout.toString().split("\n").map(Number).filter(Boolean);
    cleanup.push(() => daemons().forEach(id => process.kill(id)));

    const env = { ...process.env, HOME: root, CODEX_HOME: codex, PATH: `${bin}:${process.env.PATH}`, BOSUN_HOME: home, BOSUN_LOCAL_SOCKET_DIR: run, BOSUN_CLIENT_CREDENTIAL_KEY_FILE: join(root, "cred.key") };

    const openApp = async (data = "app", relayUrl = wsUrl) => {
      const proc = Bun.spawn(
        [PROBE_BIN, "--relay", relayUrl, "--data-dir", join(root, data), "--credential-key-file", join(root, "cred.key"), "--web-dist", dist],
        {
          stdin: "pipe", stdout: "pipe", stderr: "inherit",
          env: { ...env, BOSUN_BUNDLED_CLI_BIN: daemonBin, BOSUN_CLIENT_DATA_DIR: join(root, data), BOSUN_ALLOW_UNSIGNED_LOCAL_PEER: "1" },
        },
      );
      const reader = proc.stdout.getReader();
      let text = "";
      while (!text.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the app stopped");
        text += new TextDecoder().decode(value);
      }
      const ready = JSON.parse(text.split("\n")[0]!) as { webHostUrl: string; webBootstrapUrl: string };
      const html = await (await fetch(ready.webBootstrapUrl)).text();
      const { token } = JSON.parse(/__BOSUN_DESKTOP_BRIDGE__\s*=\s*(?:Object\.freeze\()?(\{[^)]+\})/.exec(html)![1]!) as { token: string };
      const fetchImpl: FetchLike = (input, init = {}) => {
        const headers = new Headers(init.headers);
        headers.set("Origin", ready.webHostUrl);
        headers.set("X-Bosun-Desktop-Token", token);
        return fetch(input, { ...init, headers });
      };
      const state = await (await fetchImpl(`${ready.webHostUrl}/api/desktop/state`)).json();
      const app = new DesktopBridgeDataSource({ baseUrl: ready.webHostUrl, token, client: "bosun-desktop", accountSettings: true }, state as never, { fetchImpl });
      app.startEvents();
      const quit = async () => {
        app.close();
        proc.kill();
        await proc.exited;
      };
      cleanup.push(quit);
      return { app, quit };
    };
    const signInApp = async (app: DesktopBridgeDataSource, email: string) => {
      await app.sendDesktopEmailOtp(origin, email);
      const outcome = await app.signInDesktopEmailOtp(origin, email, auth.sent.get(email)!);
      expect(outcome.kind).toBe("signedIn");
      await waitFor(() => app.connection() === "connected");
      return outcome.accountId;
    };
    const stopDaemon = async () => {
      daemons().forEach(id => process.kill(id));
      await waitFor(() => daemons().length === 0);
    };
    /** What a restart of the computer does: the app stays closed, and the daemon starts by itself. */
    const restart = async () => {
      await stopDaemon();
      Bun.spawn([daemonBin, "daemon"], { env: { ...env, BOSUN_CLIENT_DATA_DIR: join(root, "app") }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    };
    /** What an update does to a build with another signature: the data of the app stays, and can't be read. */
    const makeUnreadable = () => writeFileSync(join(root, "app", "client.sqlite"), crypto.getRandomValues(new Uint8Array(8192)));
    /** A daemon that is there and does nothing any more. */
    const freezeDaemon = () => {
      const ids = daemons();
      ids.forEach(id => process.kill(id, "SIGSTOP"));
      return ids;
    };
    /** Hangs up on this app, as daemons up to 0.1.4-rc.10 do on an app with another signature. */
    const startRefusingDaemon = async () => {
      const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "refusing-daemon.fixture.ts"), home, run], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      cleanup.push(() => daemon.kill());
      await daemon.stdout.getReader().read();
    };
    const hideDaemonProgram = (hidden: boolean) => renameSync(...(hidden ? [daemonBin, `${daemonBin}.off`] : [`${daemonBin}.off`, daemonBin]) as [string, string]);
    /** What a full disk or a refused Keychain does: nothing can be stored among the keys. */
    const refuseKeys = (refused: boolean) => {
      const [keys, kept] = [join(root, "app", "credentials.enc"), join(root, "app", "credentials.off")];
      if (refused) {
        if (existsSync(keys)) renameSync(keys, kept);
        mkdirSync(keys);
      } else {
        rmSync(keys, { recursive: true });
        if (existsSync(kept)) renameSync(kept, keys);
      }
    };
    /** The messages that the agent got, each as often as it ran. */
    const turns = () => readFileSync(join(codex, "fake-codex.log"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
      .filter(call => call.method === "turn/start").map(call => (call.params.input as { text?: string }[]).map(part => part.text ?? "").join("\n"));
    return { turns, openApp, refuseKeys, signInApp, restart, stopDaemon, freezeDaemon, hideDaemonProgram, startRefusingDaemon, daemons, makeUnreadable };
  };

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "with the app closed, the daemon of a joined computer lets a phone in; one entry after signing in again; the computer changes accounts on request",
    async () => {
      const { openApp, signInApp } = computer();
      const email = "handover-mac@example.test";
      const { app, quit } = await openApp();
      // A conversation from before there was an account.
      await app.startLocalUse();
      const local = await waitFor(() => app.machines().find(m => m.online && m.runtimes.some(rt => rt.id === "codex" && rt.login === "logged_in"))?.id, 30_000);
      await app.createThread({ machineId: local, runtimeId: "codex", permissionMode: "auto_edit", workspaceMode: "scratch", text: "登录之前的会话" });
      const replied = (source: { threads(): readonly { title: string }[] }) => source.threads().some(t => t.title.includes("登录之前的会话"));
      await waitFor(() => replied(app));

      const account = await signInApp(app, email);
      const appDevice = app.deviceId!;
      // On a Mac the app looks for the daemon by itself. Here the test does what its button does.
      await app.answerLocalMachineOffer(true);
      const machine = await waitFor(() => app.machines().find(m => m.online)?.id);

      // Signing out and in three times keeps one entry for the app and one for the computer.
      for (let i = 0; i < 3; i++) {
        await app.signOutDesktop();
        expect(await signInApp(app, email)).toBe(account);
        expect(app.deviceId).toBe(appDevice);
        // Signing out took the computer out of the account as well.
        await app.answerLocalMachineOffer(true);
        await waitFor(() => app.machines().some(m => m.id === machine && m.online && !m.leftAccount));
      }
      await waitFor(() => app.devices().some(d => d.device === machine));
      expect(app.devices().map(d => d.device).sort()).toEqual([appDevice, machine].sort());

      const phone = browser();
      await signIn(phone.client, email);
      const sponsorOnline = async () => (await phone.client.lookupAccount()).sponsorOnline;
      // Neither the app nor the daemon lets in a device other than the announced one.
      const forge = async () => {
        await waitFor(sponsorOnline, 30_000);
        const forged = await joinAs(phone.fetchImpl, account, createDevice("client"), createDevice("client").device);
        expect(forged.status).toBe(204);
        await expect(forged.joined).rejects.toThrow();
      };
      await forge();
      expect(app.devices()).toHaveLength(2);

      // Nobody has the app open. The phone signs in, and sees the computer.
      await quit();
      await forge();
      await waitFor(sponsorOnline, 30_000);
      const joining = await phone.client.startSecondaryPairing({ accountId: account, deviceName: "iPhone", platform: "iOS" });
      const joined = await joining.waitForCompletion();
      const { live } = await openSession(account, joining.device, joined.list.entries);
      await waitFor(() => live.machines().some(m => m.id === machine && m.online));
      expect(active(live)).toEqual([appDevice, machine, joining.device.device].sort());
      await waitFor(() => replied(live));

      // The app comes back, and moves to another account. The computer follows only when asked to.
      const reopened = await openApp();
      await waitFor(() => reopened.app.connection() === "connected");
      expect(reopened.app.deviceId).toBe(appDevice);

      // It lets another device in, and takes it out again. The phone stays.
      await waitFor(sponsorOnline);
      const guest = await phone.client.startSecondaryPairing({ accountId: account });
      const guestSession = await openSession(account, guest.device, (await guest.waitForCompletion()).list.entries);
      await waitFor(() => reopened.app.devices().some(d => d.device === guest.device.device));
      expect(await reopened.app.removeDevice!(guest.device.device)).toEqual({ kind: "done" });
      await waitFor(() => guestSession.live.connection() !== "connected");
      expect(reopened.app.devices().find(d => d.device === guest.device.device)?.revokedAt).toBeDefined();
      expect(live.connection()).toBe("connected");

      // The phone takes the app out of the account. The person signs in again, and is let in as a new device.
      expect(await live.removeDevice!(appDevice)).toEqual({ kind: "done" });
      await waitFor(() => reopened.app.accountRefusal());
      expect(await signInApp(reopened.app, email)).toBe(account);
      const newDevice = reopened.app.deviceId!;
      expect(newDevice).not.toBe(appDevice);
      await waitFor(() => replied(reopened.app));
      await waitFor(() => active(live).includes(newDevice));
      expect(active(live)).toEqual([newDevice, machine, joining.device.device].sort());

      // Someone else on this computer, while it is still in the first account.
      await reopened.quit();
      const other = await openApp("app-2");
      const otherAccount = await signInApp(other.app, "handover-mac-2@example.test");
      expect(otherAccount).not.toBe(account);
      await other.app.answerLocalMachineOffer(true).catch(() => {});
      await waitFor(() => other.app.localMachineOffer() === "otherAccount");
      expect(live.machines().some(m => m.id === machine && m.online)).toBe(true);
      await other.app.switchLocalMachineAccount();
      await waitFor(() => other.app.machines().some(m => m.id === machine && m.online));
      expect(other.app.localMachineOffer()).toBeNull();
      // The conversation belongs to the first account. It stays there, and is on this computer still.
      await Bun.sleep(2_000);
      expect(other.app.threads()).toEqual([]);
      expect(replied(live)).toBe(true);
      await waitFor(() => live.machines().every(m => !m.online));
      // The first account no longer takes it for a computer in use that happens to be offline.
      await waitFor(() => live.machines().find(m => m.id === machine)?.leftAccount);
    },
    180_000,
  );

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "conversations from before the sign-in are there once, also after the app starts again without the relay",
    async () => {
      const email = "handover-once@example.test";
      const start = (source: BosunDataSource, machineId: string) =>
        source.createThread({ machineId, runtimeId: "codex", permissionMode: "auto_edit", workspaceMode: "scratch", text: "Hello" });
      const answers = (source: BosunDataSource, id: string) =>
        source.thread(id)?.items.filter(item => item.kind === "assistant" && !item.streaming).length ?? 0;
      const ready = (source: BosunDataSource) =>
        waitFor(() => source.machines().find(m => m.online && m.runtimes.some(rt => rt.id === "codex" && rt.login === "logged_in"))?.id, 30_000);
      const ids = (source: BosunDataSource) => source.threads().map(t => t.id).sort();

      // An earlier installation, with two conversations of its own.
      const before = computer();
      const earlier = await before.openApp();
      const account = await before.signInApp(earlier.app, email);
      await earlier.app.answerLocalMachineOffer(true);
      const oldMachine = await ready(earlier.app);
      const history = [await start(earlier.app, oldMachine), await start(earlier.app, oldMachine)];
      await waitFor(() => history.every(id => answers(earlier.app, id) === 1));

      const mac = computer();
      let { app, quit } = await mac.openApp();
      await app.startLocalUse();
      const local = await ready(app);
      // Two that have the same name and the same words, and are not the same.
      const originals = [await start(app, local), await start(app, local)];
      await waitFor(() => originals.every(id => answers(app, id) === 1));

      await app.sendDesktopEmailOtp(origin, email);
      await app.signInDesktopEmailOtp(origin, email, auth.sent.get(email)!);
      await app.joinDesktopAccount(app.pendingAccount()!);
      await waitFor(() => app.connection() === "connected");
      await app.answerLocalMachineOffer(true);
      const machine = await waitFor(() => app.machines().find(m => m.online && m.id !== oldMachine)?.id);
      await waitFor(() => ids(app).length === 4 && ids(app).every(id => answers(app, id) === 1));
      const all = ids(app);
      const copies = all.filter(id => !history.includes(id));
      expect(copies.filter(id => originals.includes(id))).toEqual([]);

      const phone = browser();
      await signIn(phone.client, email);
      const joining = await phone.client.startSecondaryPairing({ accountId: account });
      const { live } = await openSession(account, joining.device, (await joining.waitForCompletion()).list.entries);
      await waitFor(() => ids(live).length === 4 && all.every(id => answers(live, id) === 1));
      expect(ids(live)).toEqual(all);
      await earlier.quit();
      await before.stopDaemon();
      await waitFor(() => [app, live].every(source => source.machines().some(m => m.id === oldMachine && !m.online)));

      /** The list and the counts, from the first moment on and once everything has arrived. */
      const isOnce = async () => {
        expect(ids(app)).toEqual(all);
        await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);
        await Bun.sleep(1_000);
        expect(ids(app)).toEqual(all);
        expect(app.threads().map(t => t.unread)).toEqual(app.threads().map(t => live.thread(t.id)!.summary.unread));
      };
      const reopen = async (relayUrl?: string) => {
        await quit();
        ({ app, quit } = await mac.openApp("app", relayUrl));
      };
      // Typed for one of the originals, which the list of 0.1.6 still had after a restart.
      const draft = { text: "还没有发出的话", at: 1 };
      await changeDrafts(app.accountSettings!, account, { put: [{ ...draft, id: `pane_1::${originals[0]}`, threadId: originals[0]! }] });
      await reopen();
      await isOnce();
      const [kept, ...more] = await loadDrafts(app.accountSettings!, account);
      expect(more).toEqual([]);
      expect(copies).toContain(kept!.threadId!);
      expect(kept).toEqual({ ...draft, id: `pane_1::${kept!.threadId}`, threadId: kept!.threadId! });
      // The earlier installation is put away as the same computer.
      await waitFor(() => app.canReplaceMachines?.());
      await app.replaceMachines!(answerReplacement(oldMachine, machine, true, app.machineReplacements!()));
      await waitFor(() => [app, live].every(source => source.machineReplacements!().get(oldMachine)?.by === machine));
      expect([ids(app), ids(live)]).toEqual([all, all]);
      // The relay is away, and this computer is not.
      await reopen("ws://127.0.0.1:9/ws");
      await isOnce();
      // Neither is there, and then the computer comes first.
      await mac.stopDaemon();
      await reopen("ws://127.0.0.1:9/ws");
      expect(ids(app)).toEqual(all);
      await mac.restart();
      await isOnce();
      await reopen();
      await isOnce();

      // Each message runs once, and is there once on both sides.
      const [first, second] = copies as [string, string];
      const ran = mac.turns().length;
      await waitFor(() => app.connection() === "connected");
      await app.sendMessage(first, "从 Mac 继续", []);
      await waitFor(() => [app, live].every(source => answers(source, first) === 2), 30_000);
      await live.sendMessage(first, "从网页继续", []);
      await waitFor(() => [app, live].every(source => answers(source, first) === 3), 30_000);
      await Bun.sleep(1_000);
      expect(mac.turns().slice(ran).map(text => ["从 Mac 继续", "从网页继续"].filter(sent => text.includes(sent)))).toEqual([["从 Mac 继续"], ["从网页继续"]]);
      for (const source of [app, live]) {
        const said = source.thread(first)!.items.flatMap(item => (item.kind === "user" ? [item.md] : []));
        expect(said).toEqual(["Hello", "从 Mac 继续", "从网页继续"]);
        expect(answers(source, second)).toBe(1);
        expect(ids(source)).toEqual(all);
      }
      await reopen();
      await isOnce();

      // Without the account the same conversations are here, and signing in again brings none twice.
      await app.signOutDesktop();
      await app.startLocalUse();
      await waitFor(() => app.threads().length === 2, 30_000);
      expect(await mac.signInApp(app, email)).toBe(account);
      await app.answerLocalMachineOffer(true);
      await waitFor(() => ids(app).join() === all.join() && app.machines().some(m => m.id === machine && m.online), 30_000);
      await reopen();
      await isOnce();
    },
    240_000,
  );

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "a new computer gets into an account with hundreds of threads, let in by a browser and by another computer's daemon",
    async () => {
      const count = 325;
      await relay.stop();
      const { actors: _, ...limits } = OLD_LIMITS;
      const large = await accountWithThreads(cleanup, count, limits, { port: Number(new URL(origin).port), keysPerThread: 4 });
      ({ relay, auth } = large);
      const titled = (source: { threads(): readonly { title: string }[] }) => source.threads().filter(t => t.title.startsWith("Thread ")).length;
      const { live, sockets } = await openSession(large.account, large.browser, large.list.entries);
      const closed: number[] = [];
      sockets.forEach(socket => socket.addEventListener("close", event => { closed.push(event.code); }));
      /** Signs in on a new computer. It has to be in at the first attempt, while the threads still come. */
      const getIn = async (app: DesktopBridgeDataSource) => {
        await app.sendDesktopEmailOtp(origin, large.email);
        const started = Date.now();
        const outcome = await app.signInDesktopEmailOtp(origin, large.email, auth.sent.get(large.email)!);
        if (outcome.kind !== "signedIn") await app.joinDesktopAccount(app.pendingAccount()!);
        await waitFor(() => app.connection() === "connected");
        // Two to four seconds with optimised programs.
        expect(Date.now() - started).toBeLessThan(45_000);
        await waitFor(() => titled(app) === count, 150_000);
      };

      const first = computer();
      const { app, quit } = await first.openApp();
      await getIn(app);
      expect(closed).toEqual([]);
      await app.answerLocalMachineOffer(true);
      const machine = await waitFor(() => app.machines().find(m => m.online)?.id, 30_000);

      // Only the daemon of the first computer is there now.
      await quit();
      live.close();
      const other = browser();
      await signIn(other.client, large.email);
      await waitFor(async () => !(await other.client.lookupAccount()).sponsorOnline);
      await waitFor(async () => (await other.client.lookupAccount()).sponsorOnline, 30_000);
      const second = await computer().openApp();
      await getIn(second.app);
      expect(second.app.machines().some(m => m.id === machine && m.online)).toBe(true);
    },
    420_000,
  );

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "after a restart of the computer, a phone gets in without the app being opened",
    async () => {
      const mac = computer();
      const { app, quit } = await mac.openApp();
      const email = "handover-restart@example.test";
      const account = await mac.signInApp(app, email);
      await app.answerLocalMachineOffer(true);
      const machine = await waitFor(() => app.machines().find(m => m.online)?.id);
      const phone = browser();
      await signIn(phone.client, email);
      const sponsorOnline = async () => (await phone.client.lookupAccount()).sponsorOnline;

      // While the app is open it holds its data for itself, and tells a daemon that starts again by itself.
      await mac.restart();
      await waitFor(() => app.machines().some(m => m.id === machine && !m.online));
      await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);
      await Bun.sleep(1_000);
      await quit();
      await waitFor(async () => !(await sponsorOnline()));
      await waitFor(sponsorOnline, 20_000);

      await mac.restart();
      await waitFor(async () => !(await sponsorOnline()));
      await waitFor(sponsorOnline, 20_000);
      const joining = await phone.client.startSecondaryPairing({ accountId: account });
      const { live } = await openSession(account, joining.device, (await joining.waitForCompletion()).list.entries);
      await waitFor(() => live.machines().some(m => m.id === machine && m.online));
      expect(active(live)).toHaveLength(3);
    },
    120_000,
  );

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "a sign-in that this computer cannot store says so, and a new one works",
    async () => {
      const mac = computer();
      const email = "handover-not-saved@example.test";
      const web = await firstDevice(email);
      const { app } = await mac.openApp();
      const signIn = async () => {
        await app.sendDesktopEmailOtp(origin, email);
        return (await app.signInDesktopEmailOtp(origin, email, auth.sent.get(email)!)).kind;
      };
      expect(await signIn()).toBe("enrollmentRequired");
      const first = app.pendingAccount()!;
      // The keys are asked for already, and only their storing fails.
      const stop = app.subscribe(() => {
        if (!app.pendingAccount()?.joining) return;
        stop();
        mac.refuseKeys(true);
      });
      await expect(app.joinDesktopAccount(first)).rejects.toMatchObject({ code: "handover_failed" });
      expect(app.pendingAccount()).toMatchObject({ email, active: false, notSaved: true, joining: false });

      mac.refuseKeys(false);
      // The account took this device already, and its keys were kept from before.
      expect(await signIn()).toBe("signedIn");
      await waitFor(() => app.connection() === "connected");
      expect(app.accountId).toBe(web.account);
      expect(app.pendingAccount()).toBeNull();
      // The browser and this app: the attempt that failed left no entry behind.
      await waitFor(() => active(web.live).length === 2);
      web.live.close();
    },
    120_000,
  );

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "after an update that cannot read the earlier sign-in, the computer goes on without any other device",
    async () => {
      const mac = computer();
      const email = "handover-update@example.test";
      // The account comes from a browser, so this computer never had its recovery key.
      const web = await firstDevice(email);
      const first = await mac.openApp();
      await first.app.sendDesktopEmailOtp(origin, email);
      await first.app.signInDesktopEmailOtp(origin, email, auth.sent.get(email)!);
      await first.app.joinDesktopAccount(first.app.pendingAccount()!);
      await waitFor(() => first.app.connection() === "connected");
      const [account, device] = [web.account, first.app.deviceId];
      await first.app.answerLocalMachineOffer(true);
      const machine = await waitFor(() => first.app.machines().find(m => m.online && m.runtimes.some(rt => rt.id === "codex" && rt.login === "logged_in"))?.id, 30_000);
      await first.app.createThread({ machineId: machine, runtimeId: "codex", permissionMode: "auto_edit", workspaceMode: "scratch", text: "更新之前的会话" });
      const kept = (app: DesktopBridgeDataSource) => app.threads().filter(t => t.title.includes("更新之前的会话"));
      await waitFor(() => kept(first.app).length === 1);
      await waitFor(() => first.app.connection() === "connected");
      await Bun.sleep(1_000);
      await first.quit();
      web.live.close();

      // The new app can't open the data of the old one. The daemon can't let it in either, and still runs: one of an
      // earlier version, which hangs up on an app with another signature.
      mac.makeUnreadable();
      await mac.stopDaemon();
      await mac.startRefusingDaemon();
      const { app } = await mac.openApp();
      expect(app.earlierSignInLocked()).toBe(true);
      await app.sendDesktopEmailOtp(origin, email);
      const outcome = await app.signInDesktopEmailOtp(origin, email, auth.sent.get(email)!);
      expect(outcome).toMatchObject({ kind: "enrollmentRequired", sponsorOnline: false });

      // Without the earlier keys: the conversations are on this computer once it has left the account.
      await expect(app.startLocalUse()).rejects.toMatchObject({ code: "local_in_use" });
      await app.leaveAccountForLocalUse();
      await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);
      await waitFor(() => kept(app).length === 1);

      // With them: the sign-in is finished, as the device that the account knows, and nothing is there twice.
      await app.unlockEarlierSignIn();
      expect(app.accountId).toBe(account);
      expect(app.deviceId).toBe(device);
      await waitFor(() => app.connection() === "connected");
      await app.answerLocalMachineOffer(true);
      await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);
      await waitFor(() => kept(app).length === 1);
      expect(app.devices().filter(d => d.revokedAt === undefined)).toHaveLength(3);
    },
    120_000,
  );

  test.skipIf(!process.env.CI && !(existsSync(PROBE_BIN) && existsSync(BOSUND_BIN)))(
    "a daemon that gives no answer is replaced, on request and by itself; one that was stopped is left alone",
    async () => {
      const mac = computer();
      const { app } = await mac.openApp();
      await app.startLocalUse();
      const local = await waitFor(() => app.machines().find(m => m.online)?.id);
      const [first] = mac.freezeDaemon();
      await app.answerLocalMachineOffer(true);
      expect(mac.daemons()).not.toContain(first);
      await waitFor(() => app.machines().some(m => m.id === local && m.online), 30_000);

      await mac.signInApp(app, "handover-frozen@example.test");
      await app.answerLocalMachineOffer(true);
      const machine = await waitFor(() => app.machines().find(m => m.online)?.id);
      const [second] = mac.freezeDaemon();
      // One look: between two, the old one ends before the next one is there.
      await waitFor(() => app.localMachine()?.fault === "silent", 25_000);
      await waitFor(() => app.localMachine()?.fault === "restarting", 25_000);
      await waitFor(() => mac.daemons().some(id => id !== second), 25_000);
      await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);

      await waitFor(() => app.localMachine()?.fault === undefined, 25_000);

      // The page says it when no new one comes, and its button works.
      const [third] = mac.freezeDaemon();
      mac.hideDaemonProgram(true);
      await waitFor(() => app.localMachine()?.fault === "failed", 60_000);
      expect(mac.daemons()).toEqual([]);
      mac.hideDaemonProgram(false);
      await app.answerLocalMachineOffer(true);
      expect(mac.daemons()).not.toContain(third);
      expect(mac.daemons()).toHaveLength(1);
      expect(app.localMachine()?.fault).toBeUndefined();

      // One that was killed comes back by itself.
      const [fourth] = mac.daemons();
      await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);
      await Bun.sleep(12_000);
      process.kill(fourth!, "SIGKILL");
      await waitFor(() => mac.daemons().some(id => id !== fourth), 40_000);
      await waitFor(() => app.machines().some(m => m.id === machine && m.online), 30_000);

      // One that was stopped does not, and the page says so, with the button that starts it.
      await Bun.sleep(12_000);
      await mac.stopDaemon();
      await waitFor(() => app.localMachine()?.fault === "failed", 40_000);
      await Bun.sleep(12_000);
      expect(mac.daemons()).toEqual([]);
      await app.answerLocalMachineOffer(true);
      expect(mac.daemons()).toHaveLength(1);
      expect(app.localMachine()?.fault).toBeUndefined();
    },
    300_000,
  );
});
