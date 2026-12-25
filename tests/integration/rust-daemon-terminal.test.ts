// The web app and the desktop app open terminals on a real Rust daemon, and see the servers that its agents started.
// Build the daemon first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { b64u } from "@bosun/protocol";
import { relayUrl, type TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import {
  MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession, type TerminalHandle, type TerminalTransport,
} from "../../packages/client-core/src/index.ts";
import { DesktopDirect } from "../../packages/client-core/src/desktop-direct.ts";
import type { Machine, ThreadSummary } from "../../packages/client-core/src/types.ts";
import { Daemon, hasRustDaemon, until } from "./rust-daemon/account-harness.ts";

const root = resolve(import.meta.dir, "../..");
let daemon: Daemon;
const closing: (() => void)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) close();
  await daemon?.cleanup();
});

async function browser(device: TestClient): Promise<WebLiveSession> {
  const keyStore = new MemoryDeviceKeyStore();
  await saveDeviceKeys(keyStore, device.keys);
  const session = new WebLiveSession({
    relayUrl: relayUrl(daemon.fx.relay.port!), accountId: daemon.fx.account, keyStore, localStore: new MemoryLocalStore(),
    allowInsecureLoopback: true, initialDeviceEntries: device.list.entries,
  });
  closing.push(() => session.close());
  await session.start();
  await session.waitForAuth();
  return session;
}

type Screen = { handle: TerminalHandle; text: () => string; states: string[] };

/** Opens a terminal once there is a way to the machine. */
async function openTerminal(terminals: TerminalTransport, threadId: string, machine: () => Machine | undefined): Promise<Screen> {
  await until(() => !!machine()?.terminalInstance, 15_000, "the terminals of the machine");
  const { id: machineId, terminalInstance: instance } = machine()!;
  for (let attempt = 0; ; attempt++) {
    const states: string[] = [];
    const decoder = new TextDecoder();
    let text = "";
    const handle = terminals.open({ threadId, machineId, instance: instance!, cols: 80, rows: 24 });
    handle.onState(state => states.push(state));
    handle.onError(code => states.push(code));
    handle.onOutput(bytes => { text += decoder.decode(bytes, { stream: true }); });
    await until(() => states.some(state => state === "live" || state === "lost"), 12_000, `a terminal, ${states}`);
    if (states.at(-1) === "live") return { handle, states, text: () => text };
    if (attempt === 20) throw new Error(`no terminal: ${states}`);
    await Bun.sleep(250);
  }
}

/** Runs commands with small and large output, and ends the shell. */
async function use({ handle, text, states }: Screen) {
  const type = (keys: string) => expect(handle.input(new TextEncoder().encode(keys))).toBe(true);
  const exits: unknown[] = [];
  handle.onExit(exit => exits.push(exit));
  type("echo result:$((40+2)); pwd\n");
  await until(() => text().includes("result:42") && text().includes(daemon.project), 10_000, "the answer of the shell");
  handle.resize(100, 30);
  type("stty size; seq 1 6000; echo all:$((1+1))\n");
  await until(() => text().includes("all:2"), 30_000, "all the output");
  expect(text()).toContain("30 100");
  const lines = text().split(/\r?\n/);
  expect(Array.from({ length: 6000 }, (_, n) => String(n + 1)).filter(line => !lines.includes(line))).toEqual([]);
  expect(states).not.toContain("lost");
  type("exit 3\n");
  await until(() => exits.length > 0, 10_000, "the end of the shell");
  expect(exits).toEqual([expect.objectContaining({ code: 3 })]);
}

describe.skipIf(!hasRustDaemon)("terminals on a Rust daemon", () => {
  for (const [server, split] of [["one server", false], ["a server with a live relay of its own", true]] as const) {
    test(`the web app opens one over ${server}, and lists what listens`, async () => {
      daemon = await Daemon.create({ split });
      const { client, machine } = daemon.fx;
      daemon.start();
      const thread = await daemon.createThread(client);
      client.disconnect();
      const session = await browser(client);
      const find = () => session.machines().find(({ id }) => id === machine.device);
      await until(() => !!session.thread(thread), 10_000, "the thread");
      await use(await openTerminal(session.terminals, thread, find));
      await session.setDevelopmentPorts(machine.device, true);
      await until(() => find()?.developmentPorts?.enabled === true, 10_000, "the servers to be shared");
      expect(await session.developmentServers(thread)).toEqual([]);
    }, 90_000);
  }

  test("the desktop app opens one on this computer, also without the server", async () => {
    const build = Bun.spawnSync(["cargo", "build", "--locked", "--manifest-path", "apps/desktop/Cargo.toml", "-p", "bosun-client-core", "--example", "direct_way"],
      { cwd: root, stdout: "ignore", stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    daemon = await Daemon.create();
    const { client, machine } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await until(() => !!daemon.inventory(), 10_000, "the inventory");
    const { terminalInstance } = daemon.inventory() as unknown as { terminalInstance: string };

    await client.call({ op: "development_ports_set", enabled: true });
    client.disconnect();
    const direct = desktop(client, {
      id: machine.device, online: true, terminalInstance, projects: [{ id: daemon.projectId }],
    } as unknown as Machine, { id: thread, location: { machineId: machine.device, projectId: daemon.projectId } } as unknown as ThreadSummary);
    const machineOf = () => ({ id: machine.device, terminalInstance }) as unknown as Machine;
    await use(await openTerminal(direct.terminals, thread, machineOf));
    expect(await direct.ports.list(direct.serversOf(thread))).toEqual([]);
    await daemon.fx.restartRelay(async () => {
      await use(await openTerminal(direct.terminals, thread, machineOf));
    });
  }, 240_000);
});

/** The page's side of the desktop app, over the app's core in a process of its own. */
function desktop({ keys }: TestClient, machine: Machine, thread: ThreadSummary): DesktopDirect {
  const { fx, sockets } = daemon;
  const core = Bun.spawn([resolve(root, "apps/desktop/target/debug/examples/direct_way"), relayUrl(fx.relay.port!), fx.account,
    b64u(keys.sign.seed), b64u(keys.box.secretKey), join(fx.dir, "desktop"), sockets], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const direct = new DesktopDirect({
    async dispatch({ messages }) {
      core.stdin.write(JSON.stringify({ direct: messages }) + "\n");
      core.stdin.flush();
      return { undelivered: [] };
    },
    connection: () => "connected", machine: () => machine, thread: () => thread,
  });
  void (async () => {
    let rest = "";
    for await (const text of core.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + text).split("\n");
      rest = lines.pop()!;
      for (const line of lines) direct.receive([JSON.parse(line).direct]);
    }
  })();
  closing.push(() => { direct.stop(); core.kill(); });
  return direct;
}
