import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildPortMessage, openPortMessage } from "@bosun/identity";
import { directId, PORT_REQUEST_MS, type DiscoveredPort, type PortRequest } from "@bosun/protocol";
import { LiveDevelopmentPorts } from "../../../client/src/data/live-development-ports.ts";
import { selectDevelopmentPreview, type HostRequest, type HostResponse } from "../../../client/src/data/preview-bridge.ts";
import type { VerifiedServerSnapshot } from "../../../client/src/data/server-discovery.ts";
import { runtimeAdapterFactory } from "../adapters/factory.ts";
import { fixture, TestClient, until } from "../testing/e2e.ts";

const HTTP_FIXTURE = `
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response("Bosun HTTP fixture");
    if (request.headers.get("host") !== "127.0.0.1:" + server.port) return new Response("", { status: 421 });
    if (path === "/demo-script.js") return new Response("document.title = 'Signed preview';", { headers: { "content-type": "text/javascript" } });
    if (path === "/demo-download") return new Response("private fixture", { headers: { "content-disposition": "attachment" } });
    if (path === "/demo-redirect") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/" } });
    return new Response(null, { status: 404 });
  },
});
try {
  await Bun.write("http-fixture-port", String(server.port));
  await Bun.stdin.text();
} finally {
  server.stop(true);
}
`;

async function requestPort(client: TestClient, writer: string, request: PortRequest) {
  const id = directId();
  const before = client.inbox.length;
  client.ws!.send(buildPortMessage(client.list, client.keys, writer, request, id));
  const findReply = () => {
    for (const wire of client.inbox.slice(before)) {
      if (wire.t !== "device_direct") continue;
      // Opening checks the signature, recipient, roles and checkpoint before matching a reply.
      const { sender, body } = openPortMessage(wire, client.list, client.keys);
      if (sender === writer && body.op === "port_reply" && body.replyTo === id && body.thread === request.thread) return body;
    }
  };
  await until(() => !!findReply(), 3000, "sealed ports reply");
  return findReply()!;
}

async function listPorts(client: TestClient, writer: string, thread: string): Promise<DiscoveredPort[]> {
  const body = await requestPort(client, writer, { op: "ports_list", thread });
  if (!("listeners" in body)) throw new Error("expected a port inventory reply");
  return body.listeners;
}

async function waitForPorts(
  list: () => Promise<DiscoveredPort[]>,
  matches: (listeners: DiscoveredPort[]) => boolean,
): Promise<DiscoveredPort[]> {
  const deadline = Date.now() + 7500;
  do {
    const listeners = await list();
    if (matches(listeners)) return listeners;
    await Bun.sleep(200);
  } while (Date.now() < deadline);
  throw new Error("periodic daemon scan did not update the port inventory");
}

async function readPreview(client: TestClient, threadId: string, machineId: string): Promise<string> {
  const ws = client.ws!;
  const target = { threadId, machineId };
  const origin = "http://127.0.0.1:43142";
  let handle: ((request: HostRequest) => Promise<HostResponse>) | undefined;
  const ports = new LiveDevelopmentPorts({
    current: scope => scope.threadId === threadId && scope.machineId === machineId &&
      client.keyrings.get(threadId)?.writer === machineId && ws.readyState === WebSocket.OPEN,
    send: (scope, id, body) => {
      ws.send(buildPortMessage(client.list, client.keys, scope.machineId, body, id));
      return true;
    },
    open: async (raw, invalid, badHint) => openPortMessage(raw, client.list, client.keys, invalid, badHint),
    previews: scope => scope.machineId === machineId,
  }, Date.now, {
    renderer: { enforcesPreviewBoundary: true, available: async () => true },
    host: {
      async listen(handler) {
        handle = handler;
        return { origin, close: () => { handle = undefined; } };
      },
    },
  });
  const receive = (event: MessageEvent) => {
    const raw = JSON.parse(String(event.data));
    if (raw.t === "device_direct") void ports.receive(raw);
    if (raw.t === "error" && raw.code === "direct_unavailable") ports.unavailable(raw.id);
  };
  ws.addEventListener("message", receive);
  let snapshot: VerifiedServerSnapshot | undefined;
  const unwatch = ports.watch(target, value => { snapshot = value; });
  try {
    await until(() => snapshot?.listeners.length === 1, 3000, "verified preview offer");
    const listener = snapshot!.listeners[0]!;
    const text = await ports.preview(target, listener);
    const selection = await selectDevelopmentPreview(ports, target, listener);
    if (selection.mode !== "interactive" || !handle) throw new Error("missing verified preview");
    const session = selection.session;
    try {
      const render = (path: string) => handle!({
        method: "GET", target: path, headers: [["host", "127.0.0.1:43142"], ...session.rendererHeaders(origin + path, "GET")!],
      });
      const [page, asset] = await Promise.all([render("/"), render("/demo-script.js")]);
      expect(page.status).toBe(200);
      expect(new TextDecoder().decode(page.body)).toBe("Bosun HTTP fixture");
      expect(asset.status).toBe(200);
      expect(new TextDecoder().decode(asset.body)).toBe("document.title = 'Signed preview';");
      expect((await render("/demo-download")).status).toBe(502);
      expect((await render("/demo-redirect")).status).toBe(502);
    } finally {
      session.close("tab");
    }
    expect(handle).toBeUndefined();
    return text;
  } finally {
    unwatch();
    ws.removeEventListener("message", receive);
  }
}

test.skipIf(!["darwin", "linux"].includes(process.platform))(
  "discovers and previews a real agent-owned HTTP listener through the sealed relay",
  async () => {
    const f = await fixture({ signedRelay: true });
    try {
      const demo = join(f.project.path, "demo-project");
      mkdirSync(demo);
      const project = { ...f.project, path: demo };
      const script = join(demo, "http-fixture.ts");
      await Bun.write(script, HTTP_FIXTURE);
      const argv = [process.execPath, join(import.meta.dir, "../adapters/codex/fake-app-server.ts"), "development-port", script];
      await f.bosund({ developmentPorts: true, projects: { resolve: id => id === project.id ? project : undefined },
        openAdapter: runtimeAdapterFactory({
        discover: async () => [],
        codex: { argv, developmentPorts: true },
      }) });
      const thread = await f.createThread("codex");
      const other = await f.createThread("codex");
      const list = (id = thread) => listPorts(f.client, f.machine.device, id);
      expect(await list()).toEqual([]);

      const run = async (text: string, previous?: string) => {
        expect(await f.client.call({ op: "send", thread, text, delivery: "queue" })).toMatchObject({ outcome: "accepted" });
        return f.client.waitFor(thread, body => body.kind === "run" && body.status === "completed" && body.item !== previous);
      };
      const started = await run("start fixture");
      const portFile = join(demo, "http-fixture-port");
      await until(() => Bun.file(portFile).size > 0, 3000, "HTTP fixture port");
      const port = Number(await Bun.file(portFile).text());
      const url = `http://127.0.0.1:${port}`;
      expect(await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text()).toBe("Bosun HTTP fixture");

      const listeners = await waitForPorts(list, rows => rows.some(row => row.port === port));
      expect(listeners).toHaveLength(1);
      const [entry] = listeners;
      expect(entry!.port).toBe(port);
      expect(entry!.listener).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
      expect(entry!.expiresAt).toBeGreaterThan(Date.now());
      expect(entry!.expiresAt).toBeLessThanOrEqual(Date.now() + PORT_REQUEST_MS);
      expect(await list(other)).toEqual([]);
      expect(await readPreview(f.client, thread, f.machine.device)).toMatch(
        /^HTTP\/1\.[01] 200 OK\n\nBosun HTTP fixture$/,
      );
      const preview = await requestPort(f.client, f.machine.device, {
        op: "port_preview_start", thread, listener: entry!.listener, expiresAt: entry!.expiresAt,
      });
      if (!("preview" in preview)) throw new Error("expected an interactive preview lease");
      expect(preview.preview.hostFamily).toBe("ipv4");
      const connect = { op: "port_preview_connect", thread, preview: preview.preview.id, expiresAt: Date.now() + 3000 } as const;
      expect(await requestPort(f.client, f.machine.device, connect)).toMatchObject({ stream: { listener: entry!.listener } });
      expect(await requestPort(f.client, f.machine.device, { ...connect, op: "port_preview_close" })).toMatchObject({ closed: true });
      expect(await requestPort(f.client, f.machine.device, connect)).toMatchObject({ error: "stale" });
      const connection = f.client.ws!;
      f.client.disconnect();
      await until(() => connection.readyState === WebSocket.CLOSED, 3000, "preview client disconnect");
      await f.client.connect();
      expect(entry!.expiresAt).toBeGreaterThan(Date.now());
      expect(await requestPort(f.client, f.machine.device, {
        op: "port_open", thread, listener: entry!.listener, expiresAt: entry!.expiresAt,
      })).toMatchObject({ error: "denied" });
      const [fresh] = await list();
      expect(fresh).toMatchObject({ port });

      // A concurrent socket admission must revoke earlier offers even when the
      // relay continues reporting this device online throughout the overlap.
      const replacement = new TestClient(f.client.keys, () => f.relay.port!, f.machine, f.client.list, true);
      try {
        await replacement.connect();
        expect(f.client.ws!.readyState).toBe(WebSocket.OPEN);
        const overlap = replacement.ws!;
        replacement.disconnect();
        await until(() => overlap.readyState === WebSocket.CLOSED, 3000, "overlapping client disconnect");
        expect(fresh!.expiresAt).toBeGreaterThan(Date.now());
        expect(await requestPort(f.client, f.machine.device, {
          op: "port_open", thread, listener: fresh!.listener, expiresAt: fresh!.expiresAt,
        })).toMatchObject({ error: "denied" });
        expect(await list()).toMatchObject([{ port }]);
      } finally {
        replacement.disconnect();
      }

      await run("stop fixture", started.item);
      await expect(fetch(url, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
      expect(await waitForPorts(list, rows => rows.length === 0)).toEqual([]);
    } finally {
      await f.cleanup();
    }
  },
  25_000,
);
