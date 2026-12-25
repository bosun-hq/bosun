import { describe, expect, test } from "bun:test";
import { b64u, fromB64u, type PortBody, type PortFrame } from "@bosun/protocol";
import { DevelopmentPorts } from "./development-ports.ts";
import type { DevelopmentServer } from "./types.ts";

const target = { machineId: "dev_box", threadId: "thr_a" };
const server: DevelopmentServer = { port: 3000, process: { name: "node", pid: 7 } };
const bytes = (text: string) => new TextEncoder().encode(text);

/** A machine with one server. `respond` makes the raw answer to a request. */
function machine(respond: (request: string) => string | Uint8Array, options: { pid?: number; stop?: object; deaf?: boolean } = {}) {
  const requests: string[] = [];
  let leases = 0;
  const seqs = new Map<string, number>();
  const chunks = new Map<string, Uint8Array[]>();
  const ports: DevelopmentPorts = new DevelopmentPorts((_, id, body) => {
    if (options.deaf) return false;
    queueMicrotask(() => answer(id, body));
    return true;
  });
  const say = (body: object) => ports.receive({ sender: target.machineId, body: { thread: target.threadId, ...body } as PortBody });
  function frame(on: PortFrame, payload: object) {
    const seq = seqs.get(on.stream) ?? 0;
    seqs.set(on.stream, seq + 1);
    say({ op: "port_stream", listener: on.listener, stream: on.stream, seq, ...payload });
  }
  function next(on: PortFrame) {
    const chunk = chunks.get(on.stream)!.shift();
    frame(on, chunk ? { kind: "data", data: b64u(chunk) } : { kind: "fin" });
  }
  function answer(id: string, body: PortBody) {
    const reply = (value: object) => say({ op: "port_reply", replyTo: id, ...value });
    if (body.op === "ports_list")
      return reply({ listeners: [{ listener: "lst", port: 3000, expiresAt: Date.now() + 9_000, process: { name: "node", pid: options.pid ?? 7 } }] });
    if (body.op === "port_stop") return reply(options.stop ?? { stopped: true });
    if (body.op === "port_open") return reply({ stream: { id: `str${++leases}`, listener: "lst", expiresAt: Date.now() + 60_000 } });
    if (body.op !== "port_stream") return;
    if (body.kind === "data") {
      const request = new TextDecoder().decode(fromB64u(body.data));
      requests.push(request);
      const raw = respond(request);
      const all = typeof raw === "string" ? bytes(raw) : raw;
      chunks.set(body.stream, Array.from({ length: Math.ceil(all.length / 8192) }, (_, i) => all.slice(i * 8192, (i + 1) * 8192)));
      frame(body, { kind: "ack", ack: body.seq });
    } else if (body.kind === "fin" || body.kind === "ack") next(body);
  }
  return { ports, requests };
}
const html = (body: string, head = "") => `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n${head}\r\n${body}`;

describe("development servers", () => {
  test("lists servers with their process", async () => {
    expect(await machine(() => "").ports.list(target)).toEqual([server]);
  });

  test("reads a long page in order", async () => {
    const page = `<p>${"页".repeat(20_000)}</p>`;
    expect(await machine(() => html(page)).ports.page(target, server)).toEqual({ path: "/", status: 200, html: true, text: page });
  });

  test("follows a redirect on the same server only", async () => {
    const to = (location: string) => machine(request => (request.startsWith("GET / ") ? `HTTP/1.1 302 Found\r\nLocation: ${location}\r\n\r\n` : html("ok")));
    const local = to("http://127.0.0.1:3000/en?x=1");
    expect(await local.ports.page(target, server)).toMatchObject({ path: "/en?x=1", text: "ok" });
    expect(local.requests[1]).toStartWith("GET /en?x=1 HTTP/1.0\r\nHost: localhost:3000\r\n");
    for (const elsewhere of ["https://example.com/", "http://localhost:3001/", "//example.com/", "/"])
      await expect(to(elsewhere).ports.page(target, server)).rejects.toMatchObject({ code: "redirect" });
  });

  test("refuses what it can't show as text", async () => {
    for (const raw of ["", "nonsense", "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\n\r\nx", html("x", "Content-Encoding: br\r\n"), html("a\0b"), new Uint8Array([0xff, 0xfe])])
      await expect(machine(() => raw).ports.page(target, server)).rejects.toMatchObject({ code: "unsupported_response" });
    await expect(machine(() => html("x".repeat(600_000))).ports.page(target, server)).rejects.toMatchObject({ code: "too_large" });
  });

  test("never acts on another process that took the port", async () => {
    const { ports, requests } = machine(() => html("x"), { pid: 8 });
    await expect(ports.page(target, server)).rejects.toMatchObject({ code: "stale" });
    await expect(ports.stop(target, server)).rejects.toMatchObject({ code: "stale" });
    expect(requests).toEqual([]);
  });

  test("says why a stop did nothing", async () => {
    await machine(() => "").ports.stop(target, server);
    await expect(machine(() => "", { stop: { error: "unavailable" } }).ports.stop(target, server)).rejects.toMatchObject({ code: "stop_failed" });
    await expect(machine(() => "", { deaf: true }).ports.stop(target, server)).rejects.toMatchObject({ code: "disconnected" });
  });

  test("a lost connection ends what is open, and only the machine asked can answer", async () => {
    let id = "";
    const ports = new DevelopmentPorts((_, sent) => Boolean((id = sent)));
    const reply = { op: "port_reply", thread: target.threadId, replyTo: "", listeners: [] } as Extract<PortBody, { op: "port_reply" }>;
    const list = ports.list(target);
    ports.receive({ sender: "dev_other", body: { ...reply, replyTo: id, error: "denied" } as unknown as PortBody });
    ports.disconnected();
    await expect(list).rejects.toMatchObject({ code: "disconnected" });
  });
});
