import { afterEach, describe, expect, test } from "bun:test";
import { buildPortMessage, buildTerminalMessage, openPortMessage, openTerminalMessage } from "@bosun/identity";
import { b64u, fromB64u, terminalHandle, type TerminalReply, type TerminalRequest } from "@bosun/protocol";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";
import { createTerminalTabs, type TerminalTabs } from "./terminal.ts";

afterEach(closeSessions);

type Harness = Awaited<ReturnType<typeof createAccountHarness>>;
const project = { id: "prj_1", name: "bosun", path: "/p" };

/** The machine's shell: it says everything back. */
function shell(h: Harness, instance: string) {
  const requests: TerminalRequest[] = [];
  const open = new Map<string, { attachment: string; offset: number }>();
  h.onDirect = (msg, socket) => {
    const body = openTerminalMessage(msg, h.list, h.machine).body as TerminalRequest;
    requests.push(body);
    const { thread, machine, project, epoch, terminal, attachment: _, ...rest } = body as TerminalRequest & { attachment?: string };
    const binding = { thread, machine, project, epoch, terminal, instance: rest.instance, expiresAt: Date.now() + 5_000 };
    const say = (reply: object) => socket.push(JSON.parse(
      buildTerminalMessage(h.list, h.machine, h.phone.device, { ...binding, op: "terminal_output", ...reply } as TerminalReply)) as Wire);
    if (body.op === "terminal_open") {
      const replyTo = (msg.cmd as { id: string }).id;
      if (body.instance !== instance) return say({ replyTo, error: "stale" });
      const running = { attachment: terminalHandle(), offset: open.get(terminal)?.offset ?? 0 };
      open.set(terminal, running);
      say({ replyTo, attachment: running.attachment, start: 0, end: running.offset });
    } else if (body.op === "terminal_input") {
      const running = open.get(terminal)!;
      say({ attachment: running.attachment, offset: running.offset, data: body.data });
      running.offset += fromB64u(body.data).length;
    }
  };
  return requests;
}

async function ready(options: { liveRelay?: string } = {}) {
  const h = await createAccountHarness();
  h.liveRelay = options.liveRelay;
  const instance = terminalHandle();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({ projects: [project], terminalInstance: instance, terminalPolicy: { mode: "account", revision: 3, localOverride: null } });
  const machine = () => session.machines().find(m => m.id === h.machine.device);
  await until(() => machine()?.terminalInstance === instance);
  const tabs = createTerminalTabs({ threadId: h.thread, transport: session.terminals, machine, connection: () => session.connection() });
  return { h, session, machine, tabs, instance };
}

const state = (tabs: TerminalTabs) => tabs.getSnapshot().tabs[0]?.state;

async function typesBack(tabs: TerminalTabs) {
  let text = "";
  const added = tabs.add({ cols: 90, rows: 30 });
  if (!added.ok) throw new Error(added.reason);
  tabs.attachSink(added.id, { write: bytes => { text += new TextDecoder().decode(bytes); }, gap: () => {}, reset: () => { text = ""; } });
  await until(() => state(tabs) === "live");
  tabs.input(added.id, new TextEncoder().encode("ls 目录\r"));
  await until(() => text === "ls 目录\r");
}

describe("terminals", () => {
  test("open on the thread's machine over the account's socket", async () => {
    const { h, tabs, instance } = await ready();
    const requests = shell(h, instance);
    await typesBack(tabs);
    expect(requests[0]).toMatchObject({ op: "terminal_open", thread: h.thread, machine: h.machine.device, project: "prj_1", epoch: 0, cols: 90, rows: 30 });
    tabs.dispose();
  });

  test("go through the separate live relay that the account service names", async () => {
    const { h, tabs, instance, session } = await ready({ liveRelay: "ws://127.0.0.1:49998" });
    shell(h, instance);
    await until(() => h.received.some(({ msg }) => msg.t === "direct_flow"));
    await typesBack(tabs);
    expect(session.reachesDevelopmentServers).toBe(true);
    tabs.dispose();
  });

  test("a live relay that isn't secure is refused", async () => {
    const { h, tabs, session } = await ready({ liveRelay: "ws://relay.example.test" });
    expect(tabs.add().ok).toBe(true);
    expect(tabs.getSnapshot().tabs[0]).toMatchObject({ state: "closed", error: "relay_origin_mismatch" });
    expect(session.reachesDevelopmentServers).toBe(false);
    expect(h.received.some(({ msg }) => msg.t === "relay_token_request")).toBe(false);
    tabs.dispose();
  });

  test("the thread's servers are read over the separate relay too", async () => {
    const { h, session } = await ready({ liveRelay: "ws://127.0.0.1:49998" });
    h.onDirect = (msg, socket) => {
      const { id } = openPortMessage(msg, h.list, h.machine);
      socket.push(JSON.parse(buildPortMessage(h.list, h.machine, h.phone.device, {
        op: "port_reply", thread: h.thread, replyTo: id,
        listeners: [{ listener: b64u(new Uint8Array(16)), port: 3000, expiresAt: Date.now() + 9_000 }],
      })) as Wire);
    };
    await until(() => h.received.some(({ msg }) => msg.t === "direct_flow"));
    expect(await session.developmentServers(h.thread)).toEqual([{ port: 3000 }]);
  });

  test("a machine that turned terminals off offers none", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
    h.announce({ projects: [project], terminalInstance: terminalHandle(), terminalPolicy: { mode: "account", revision: 4, localOverride: "disabled" } });
    await until(() => session.machines().some(m => m.terminalPolicy));
    expect(session.machines()[0]!.terminalInstance).toBeUndefined();
  });

  test("the connection's end keeps the tab and attaches it again", async () => {
    const { h, tabs, instance } = await ready();
    const requests = shell(h, instance);
    await typesBack(tabs);
    h.drop();
    await until(() => state(tabs) === "reconnecting");
    await until(() => state(tabs) === "live", 10_000);
    expect(requests.filter(r => r.op === "terminal_open").at(-1)).toMatchObject({ after: 10, terminal: requests[0]!.terminal });
    tabs.dispose();
  }, 15_000);
});
