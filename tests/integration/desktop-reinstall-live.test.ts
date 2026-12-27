// A computer is set up again: real daemons that pair anew, the engine of the Mac app, and two web clients on one account.
// The agent is scripted. What a page writes down by itself runs here as in `useReplacementSync`.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  answerReplacement, DesktopBridgeDataSource, MemoryDeviceKeyStore, MemoryLocalStore, partitionMachines, prepareAccountLocalStore, projectHomesOf,
  replacementQuestions, replacementUpdates, saveDeviceKeys, WebAccountClient, WebLiveSession, type BosunDataSource, type FetchLike,
} from "../../packages/client-core/src/index.ts";
import { testAccountAuth } from "../../apps/api/src/access-fixture.ts";
import { startRelay } from "../../apps/api/src/server.ts";
import { RUST_BOSUND } from "./rust-daemon/binary.ts";
import { createSignedInWebSession } from "./web-session.ts";

const PROBE_BIN = process.env.BOSUN_DESKTOP_PROBE_BIN ?? resolve(import.meta.dir, "../../apps/desktop/target/debug/examples/desktop_sync_probe");
const EMAIL = "reinstall@example.test";
/** The web clients are elsewhere, as the relay allows one address only so many pairings. */
const openSocket = (url: string) => new WebSocket(url, { headers: { "x-fixture-ip": "192.0.2.1" } } as unknown as string[]);

async function until<T>(label: string, fn: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

let root: string;
let origin: string;
let wsUrl: string;
let auth: ReturnType<typeof testAccountAuth>;
let relay: ReturnType<typeof startRelay>;
let cleanup: (() => unknown)[];

beforeEach(async () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  [origin, wsUrl] = [`http://127.0.0.1:${port}`, `ws://127.0.0.1:${port}/ws`];
  auth = testAccountAuth("open");
  auth.options.origin = origin;
  relay = startRelay({ hostname: "127.0.0.1", port, dbPath: ":memory:", accountAuth: auth.options, webOrigins: ["http://localhost:5173"], pairIpHeader: "x-fixture-ip" });
  await relay.ready;
  root = mkdtempSync(join(tmpdir(), "bosun-reinstall-"));
  cleanup = [];
});
afterEach(async () => {
  for (const undo of cleanup.reverse()) await undo();
  await relay.stop();
  rmSync(root, { recursive: true, force: true });
});

/** A computer that keeps the logs of its agents. Each `install` is a new Bosun on it. */
function computer(name: string) {
  const home = join(root, name);
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, ".codex/sessions"), { recursive: true });
  writeFileSync(join(home, ".codex/auth.json"), "{}");
  symlinkSync(join(import.meta.dir, "rust-daemon.fixture.ts"), join(home, "bin/codex"));
  let installs = 0;
  return {
    home,
    async install(session: WebLiveSession) {
      const data = join(home, `install-${++installs}`);
      for (const dir of [data, join(data, "run")]) mkdirSync(dir, { mode: 0o700 });
      const env = {
        PATH: `${join(home, "bin")}:${process.env.PATH}`, HOME: home, CODEX_HOME: join(home, ".codex"),
        BOSUN_HOME: join(data, "bosun"), XDG_RUNTIME_DIR: join(data, "run"),
      };
      let screen = "";
      const answers: [RegExp, string][] = [[/match the approving device\?/, "y"], [/Join account acc_\w+ through ws:\/\/127/, "y"]];
      const invite = await session.inviteMachine();
      const joining = Bun.spawn([RUST_BOSUND, ...invite.command.replaceAll("'", "").split(" ").slice(1)], {
        env,
        terminal: {
          cols: 120, rows: 60,
          data(term, bytes) {
            screen += new TextDecoder().decode(bytes);
            while (answers[0]?.[0].test(screen)) term.write(`${answers.shift()![1]}\r`);
          },
        },
      });
      cleanup.push(() => joining.kill());
      const machine = await (await (await invite.compare()).confirm(true))!.confirm();
      expect(await joining.exited).toBe(0);

      let daemon: Bun.Subprocess | undefined;
      const stop = async () => {
        daemon?.kill();
        await daemon?.exited;
      };
      cleanup.push(stop);
      return {
        id: machine.device,
        start: () => { daemon = Bun.spawn([RUST_BOSUND, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }); },
        stop,
      };
    },
  };
}

/** A second browser, signed in to the same account. */
async function secondBrowser(account: string) {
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
  const client = new WebAccountClient({ relayUrl: wsUrl, allowInsecureLoopback: true, fetchImpl, openSocket });
  await client.sendEmailOtp(EMAIL);
  await client.verifyEmailOtp(EMAIL, auth.sent.get(EMAIL)!);
  const joining = await client.startSecondaryPairing({ accountId: account, deviceName: "Phone", platform: "web" });
  const { list } = await joining.waitForCompletion();
  const [keyStore, localStore] = [new MemoryDeviceKeyStore(), new MemoryLocalStore()];
  await saveDeviceKeys(keyStore, joining.device);
  await prepareAccountLocalStore(localStore, account);
  return async () => {
    const live = new WebLiveSession({
      relayUrl: wsUrl, accountId: account, keyStore, localStore, allowInsecureLoopback: true, requireExistingKeys: true, initialDeviceEntries: list.entries,
      openSocket,
    });
    cleanup.push(() => live.close());
    await live.start();
    await live.waitForAuth(10_000);
    return live;
  };
}

/** The Mac app without its window. */
async function openMacApp() {
  const [data, dist, key] = [join(root, "mac"), join(root, "dist"), join(root, "cred.key")];
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");
  writeFileSync(key, new Uint8Array(32).fill(7));
  chmodSync(key, 0o600);
  const proc = Bun.spawn([PROBE_BIN, "--relay", wsUrl, "--data-dir", data, "--credential-key-file", key, "--web-dist", dist], {
    env: { ...process.env, HOME: join(root, "mac-home"), BOSUN_HOME: join(root, "mac-home/bosun") }, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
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
  const app = new DesktopBridgeDataSource({ baseUrl: ready.webHostUrl, token, client: "bosun-desktop" }, state as never, { fetchImpl });
  app.startEvents();
  const quit = async () => {
    app.close();
    proc.kill();
    await proc.exited;
  };
  cleanup.push(quit);
  return { app, quit };
}

const kept = (source: BosunDataSource) => source.machineReplacements?.() ?? new Map();
const listed = (source: BosunDataSource) => {
  const { active, inactive } = partitionMachines(source.machines(), new Set(), kept(source));
  return JSON.stringify([active.map(m => m.id).sort(), inactive.map(row => [row.machine.id, row.reason === "superseded" ? row.by.id : row.reason]).sort()]);
};
/** What an open page does after each change. */
async function settle(source: BosunDataSource) {
  if (!source.canReplaceMachines?.()) return;
  const changes = replacementUpdates(source.machines(), kept(source));
  if (changes.size > 0) await source.replaceMachines!(changes);
}

test("a computer that is set up again is one machine on every client, and its conversations stay", async () => {
  const { session: web, accountId } = await createSignedInWebSession(relay.port!, EMAIL, auth.sent, { openSocket });
  cleanup.push(() => web.close());
  const openPhone = await secondBrowser(accountId);
  let phone = await openPhone();
  let mac = await openMacApp();
  await mac.app.sendDesktopEmailOtp(origin, EMAIL);
  const outcome = await mac.app.signInDesktopEmailOtp(origin, EMAIL, auth.sent.get(EMAIL)!);
  if (outcome.kind === "enrollmentRequired") await mac.app.joinDesktopAccount({ serviceUrl: origin, accountId, email: EMAIL });
  await until("the Mac app", () => mac.app.connection() === "connected");
  const clients = (): [string, BosunDataSource][] => [["web", web], ["phone", phone], ["mac", mac.app]];

  /** Every client lists `active`, and `old` as earlier enrollments of `by`. Only `writer` may write. */
  const shows = async (label: string, active: string[], old: string[], by: string, writer?: BosunDataSource) => {
    const expected = JSON.stringify([[...active].sort(), old.map(id => [id, by]).sort()]);
    for (const [name, client] of clients()) {
      await until(`${label}, ${name}`, async () => {
        if (writer) await settle(writer);
        return listed(client) === expected;
      }).catch(error => { throw new Error(`${error}: ${listed(client)} instead of ${expected}`); });
    }
  };

  const mini = computer("mini");
  const enrollments: Awaited<ReturnType<typeof mini.install>>[] = [];
  const threads: string[] = [];
  // A folder without Git is known only by its path.
  const notes = join(mini.home, "notes");
  mkdirSync(notes);
  let noted = "";
  const addNotes = async (machineId: string) => {
    const top = await web.browseFolders!(machineId);
    const page = await web.browseFolders!(machineId, { folder: top.folder, child: top.names.indexOf("notes") });
    return web.addFolder!(machineId, page.folder);
  };
  for (let n = 0; n < 4; n++) {
    const now = await mini.install(web);
    now.start();
    await until("its inventory", () => web.machines().find(m => m.id === now.id)?.usage?.sources?.codex);
    // The first replacement is found by the web client, the others by the Mac app.
    await shows(`install ${n + 1}`, [now.id], enrollments.map(({ id }) => id), now.id, n === 1 ? web : mac.app);
    enrollments.push(now);
    if (n < 2) {
      threads.push(await web.createThread({ machineId: now.id, workspaceMode: "scratch", runtimeId: "codex", permissionMode: "auto_edit", text: `第 ${n + 1} 次安装的会话` }));
      await until("a reply", () => web.thread(threads[n]!)?.items.some(item => item.kind === "assistant" && !item.streaming));
    }
    if (n === 0) {
      const projectId = await addNotes(now.id);
      noted = await web.createThread({ machineId: now.id, projectId, workspaceMode: "main", runtimeId: "codex", permissionMode: "auto_edit", text: "整理笔记" });
      await until("a reply", () => web.thread(noted)?.items.some(item => item.kind === "assistant" && !item.streaming));
      await until("the project everywhere", () => clients().every(([, client]) => client.machines().find(m => m.id === now.id)?.projects.length === 1));
    }
    if (n < 3) {
      await now.stop();
      await until("it to be offline", () => clients().every(([, client]) => client.machines().find(m => m.id === now.id)?.online === false));
    }
  }
  const last = enrollments[3]!;
  const old = enrollments.slice(0, 3).map(({ id }) => id);

  // Both conversations are there on every client, and still name the enrollment that wrote them.
  for (const [name, client] of clients()) {
    for (const [n, id] of threads.entries()) {
      const row = await until(`conversation ${n + 1}, ${name}`, () => client.threads().find(thread => thread.id === id && thread.title !== "正在读取的会话"));
      expect(row.location.machineId).toBe(old[n]!);
    }
    expect(client.threads().filter(thread => threads.includes(thread.id))).toHaveLength(2);
  }
  // The folder is added again: it is the same project on every client, and its conversation goes on in it.
  const again = await addNotes(last.id);
  for (const [name, client] of clients()) {
    await until(`one project, ${name}`, () => client.machines().find(m => m.id === last.id)?.projects.length === 1);
    const homes = projectHomesOf(client);
    expect(homes.list.map(home => home.members.map(m => m.machineId))).toEqual([[last.id, old[0]!]]);
    expect(homes.ofThread(noted)?.key).toBe(homes.list[0]!.key);
  }
  const { threadId: moved } = await web.moveThread(noted, { machineId: last.id, projectId: again, workspaceMode: "main", runtimeId: "codex", permissionMode: "auto_edit" });
  await web.sendMessage(moved, "接着整理", []);
  await until("a reply in the folder", () => web.thread(moved)?.items.some(item => item.kind === "assistant" && !item.streaming));
  await until("its place", () => web.thread(moved)?.summary.location.path === notes);
  expect(web.thread(moved)?.summary).toMatchObject({ continues: noted, location: { machineId: last.id, projectId: again, workspaceMode: "main" } });

  // Nothing was removed from the account.
  expect(web.devices().filter(d => d.role === "machine" && d.revokedAt === undefined)).toHaveLength(4);

  // The first installation runs again: it is a machine of its own until it stops.
  enrollments[0]!.start();
  await shows("an old one online", [last.id, old[0]!], old.slice(1), last.id, web);
  await until("the decision to be withdrawn", () => clients().every(([, client]) => kept(client).get(old[0]!)?.by === null));
  await enrollments[0]!.stop();
  await shows("it stopped again", [last.id], old, last.id, web);

  // The agent is turned off, so its log source is gone, and the computer goes away for a while.
  await web.setRuntimeEnabled(last.id, "codex", false);
  await until("no log source", () => clients().every(([, client]) => client.machines().find(m => m.id === last.id)?.usage?.sources?.codex === undefined));
  await shows("agent off", [last.id], old, last.id, web);
  await last.stop();
  await until("the computer to be offline", () => clients().every(([, client]) => client.machines().find(m => m.id === last.id)?.online === false));
  await shows("offline", [last.id], old, last.id, web);

  // Clients that start again know it before they reach the account, and after.
  await mac.quit();
  mac = await openMacApp();
  expect(listed(mac.app)).toBe(JSON.stringify([[last.id], old.map(id => [id, last.id]).sort()]));
  phone.close();
  phone = await openPhone();
  last.start();
  await until("the computer to be back", () => clients().every(([, client]) => client.machines().find(m => m.id === last.id)?.online));
  await shows("back", [last.id], old, last.id, mac.app);
  await web.setRuntimeEnabled(last.id, "codex", true);
  await until("the agent to be on", () => clients().every(([, client]) => !client.machines().find(m => m.id === last.id)?.disabledRuntimes?.includes("codex")));
  await shows("agent on", [last.id], old, last.id, mac.app);
}, 90_000);

test("what the log sources can't tell is asked, and one answer counts on every client", async () => {
  const { session: web, accountId } = await createSignedInWebSession(relay.port!, EMAIL, auth.sent, { openSocket });
  cleanup.push(() => web.close());
  const phone = await (await secondBrowser(accountId))();
  const mac = await openMacApp();
  await mac.app.sendDesktopEmailOtp(origin, EMAIL);
  const outcome = await mac.app.signInDesktopEmailOtp(origin, EMAIL, auth.sent.get(EMAIL)!);
  if (outcome.kind === "enrollmentRequired") await mac.app.joinDesktopAccount({ serviceUrl: origin, accountId, email: EMAIL });
  await until("the Mac app", () => mac.app.connection() === "connected");
  const clients: BosunDataSource[] = [web, phone, mac.app];

  // Two home folders on one host: the same name, and nothing in common.
  const before = await computer("before").install(web);
  before.start();
  await until("the first inventory", () => web.machines().find(m => m.id === before.id)?.usage?.sources?.codex);
  await before.stop();
  const after = await computer("after").install(web);
  after.start();
  await until("the second inventory", () => clients.every(client =>
    client.machines().find(m => m.id === after.id)?.usage?.sources?.codex && client.machines().find(m => m.id === before.id)?.online === false));
  await until("the Mac app to have read the settings", () => mac.app.canReplaceMachines?.());

  const both = JSON.stringify([[before.id, after.id].sort(), []]);
  const one = JSON.stringify([[after.id], [[before.id, after.id]]]);
  for (const client of clients) {
    await settle(client);
    expect(listed(client)).toBe(both);
    expect(replacementQuestions(client.machines(), kept(client), new Set()).map(q => [q.old.id, q.now.id])).toEqual([[before.id, after.id]]);
  }
  await mac.app.replaceMachines!(answerReplacement(before.id, after.id, true, kept(mac.app)));
  for (const client of clients) await until("one machine", () => listed(client) === one);
  // The person takes it back on the phone.
  await phone.replaceMachines(answerReplacement(before.id, after.id, false, kept(phone)));
  for (const client of clients) {
    await until("two machines", () => listed(client) === both);
    expect(replacementQuestions(client.machines(), kept(client), new Set())).toEqual([]);
  }
}, 90_000);
