import { expect, test } from "bun:test";
import { b64u, directId, terminalEnvelopeId, terminalHandle } from "@bosun/protocol";
import { DesktopBridgeDataSource } from "./desktop-bridge.ts";

const machine = `dev_${"m".repeat(26)}`;
const thread = `thr_${"t".repeat(26)}`;
const instance = terminalHandle();
const ckpt = { account: `acc_${"a".repeat(26)}`, seq: 1, hash: b64u(new Uint8Array(32)) };
const bytes = (text: string) => b64u(new TextEncoder().encode(text));

type Sent = { to: string; id: string; body: Record<string, unknown> };

/** The app on the other side of the bridge. `lose` names the operations whose messages find no way. */
async function app({ lose = [] as string[], directMessages = true } = {}) {
  const sent: Sent[] = [];
  const requests: string[][] = [];
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let look = 0;
  let machineAnswers = () => {};
  const say = (event: string, data: object) => stream!.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  const state = (connectionState: string, online = true) => ({
    connectionState, authState: "signed_out", toasts: [],
    machines: [{ id: machine, name: "Mac", platform: "darwin", online, isLocal: false, lastSeenMs: 1, runtimes: [],
      reported: { terminalInstance: instance, terminalPolicy: { mode: "account", revision: 1 } } }],
    projects: [{ id: "prj_a", machineId: machine, name: "a", path: "/a" }],
    threads: [{ id: thread, title: "One", machineId: machine, machineName: "Mac", projectId: "prj_a", runtime: "claude", permissionMode: "auto_edit",
      workspaceMode: "shared", badge: "done", unreadCount: 0, pendingAttentionCount: 0, pinned: false, archived: false, preview: "", updatedAtMs: 1 }],
  });
  const show = (connectionState: string, online = true) => say("state", {
    look: ++look, full: true, state: state(connectionState, online), stateGone: [], threadDetails: {}, threadsGone: [], artifactPreviews: {},
  });
  const answer = (id: string, body: object) => say("direct", { direct: [{ id, sender: machine, body: { ckpt, ...body } }] });
  const bridge = new DesktopBridgeDataSource(
    { baseUrl: "http://127.0.0.1:45678", token: "test_token", client: "bosun-desktop", directMessages }, undefined, {
      fetchImpl: async (input, init) => {
        if (String(input).endsWith("/state")) return new Response("", { status: 503 });
        if (String(input).endsWith("/events")) return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }));
        const action = JSON.parse(String(init!.body)) as { messages: Sent[]; sendId?: string };
        if (action.sendId) {
          say("stored", { stored: action.sendId });
          return new Promise<Response>(resolve => (machineAnswers = () => resolve(Response.json({ ok: true, outcome: { kind: "ok" } }))));
        }
        const { messages } = action;
        requests.push(messages.map(({ body }) => String(body.op)));
        const lost = messages.filter(({ body }) => lose.includes(String(body.op)));
        for (const message of messages) if (!lost.includes(message)) sent.push(message);
        return Response.json({ ok: true, outcome: { kind: "directSent", undelivered: lost.map(({ id }) => id) } });
      },
    },
  );
  await until(() => stream !== undefined);
  show("connected");
  await until(() => bridge.connection() === "connected");
  return { bridge, sent, requests, say, show, answer, machineAnswers: () => machineAnswers(), end: () => stream!.close() };
}

async function until(check: () => boolean) {
  for (let n = 0; n < 200 && !check(); n++) await Bun.sleep(2);
  expect(check()).toBe(true);
}

async function terminal(host: Awaited<ReturnType<typeof app>>) {
  const handle = host.bridge.terminals!.open({ threadId: thread, machineId: machine, instance, cols: 80, rows: 24 });
  const states: string[] = [];
  const output: string[] = [];
  handle.onState(state => states.push(state));
  handle.onOutput(chunk => output.push(new TextDecoder().decode(chunk)));
  await until(() => host.sent.some(({ body }) => body.op === "terminal_open") || states.includes("lost"));
  const open = host.sent.find(({ body }) => body.op === "terminal_open");
  const { thread: _, op, cols, rows, ...rest } = open?.body ?? {};
  const binding = { thread, ...rest, expiresAt: Date.now() + 5_000 };
  const attachment = terminalHandle();
  const attach = () => host.answer(terminalEnvelopeId(), { op: "terminal_output", ...binding, replyTo: open!.id, attachment, start: 0, end: 0 });
  return { handle, states, output, open, binding, attachment, attach };
}

test("a terminal opens on the machine, takes keys and shows what comes back", async () => {
  const host = await app();
  expect(host.bridge.machines()[0]).toMatchObject({ terminalInstance: instance });
  const { handle, states, output, open, binding, attachment, attach } = await terminal(host);
  expect(open).toMatchObject({ to: machine, body: { thread, machine, project: "prj_a", cols: 80, rows: 24 } });
  attach();
  await until(() => states.at(-1) === "live");

  expect(handle.input(new TextEncoder().encode("ls"))).toBe(true);
  expect(handle.input(new TextEncoder().encode("\r"))).toBe(true);
  await until(() => host.sent.filter(({ body }) => body.op === "terminal_input").length === 2);
  expect(host.sent.filter(({ body }) => body.op === "terminal_input").map(({ body }) => [body.seq, body.data])).toEqual([[0, bytes("ls")], [1, bytes("\r")]]);

  host.answer(terminalEnvelopeId(), { op: "terminal_output", ...binding, attachment, offset: 0, data: bytes("a.txt") });
  await until(() => output.join("") === "a.txt");
  host.bridge.close();
});

test("a terminal is lost with the machine, the connection or the page's stream", async () => {
  for (const lose of [
    (host: Awaited<ReturnType<typeof app>>) => host.show("connected", false),
    (host: Awaited<ReturnType<typeof app>>) => host.show("connecting"),
    (host: Awaited<ReturnType<typeof app>>) => host.end(),
  ]) {
    const host = await app();
    const { states, attach } = await terminal(host);
    attach();
    await until(() => states.at(-1) === "live");
    lose(host);
    await until(() => states.at(-1) === "lost");
    host.bridge.close();
  }
});

test("a message without a way ends what waits for it", async () => {
  const host = await app({ lose: ["terminal_open", "ports_list"] });
  expect((await terminal(host)).states.at(-1)).toBe("lost");
  await expect(host.bridge.developmentServers!(thread)).rejects.toMatchObject({ code: "disconnected" });
  host.bridge.close();
});

test("lists the servers of a thread", async () => {
  const host = await app();
  const list = host.bridge.developmentServers!(thread);
  await until(() => host.sent.length === 1);
  const { id, body } = host.sent[0]!;
  expect(body).toEqual({ op: "ports_list", thread, details: true });
  host.answer(directId(), { op: "port_reply", thread, replyTo: id,
    listeners: [{ listener: terminalHandle(), port: 5173, expiresAt: Date.now() + 9_000, process: { name: "node", pid: 7 } }] });
  expect(await list).toEqual([{ port: 5173, process: { name: "node", pid: 7 } }]);
  expect(host.requests).toEqual([["ports_list"]]);
  await expect(host.bridge.developmentServers!("thr_unknown")).rejects.toMatchObject({ code: "unknown_thread" });
  host.bridge.close();
});

test("an older app offers neither", async () => {
  const { bridge } = await app({ directMessages: false });
  expect([bridge.terminals, bridge.developmentServers]).toEqual([undefined, undefined]);
  bridge.close();
});

test("a message is stored before its machine answers", async () => {
  const { bridge, machineAnswers } = await app();
  const happened: string[] = [];
  const sent = bridge.sendMessage(thread, "hello", [], undefined, () => happened.push("stored")).then(() => happened.push("answered"));
  await until(() => happened.length > 0);
  expect(happened).toEqual(["stored"]);
  machineAnswers();
  await sent;
  expect(happened).toEqual(["stored", "answered"]);
  bridge.close();
});
