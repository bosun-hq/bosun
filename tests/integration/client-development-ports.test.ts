import { expect, test } from "bun:test";
import { b64u, fromB64u, portHandle, PORT_REQUEST_MS, PORT_STREAM_MS, type PortBody, type PortFrame, type PortReply } from "@bosun/protocol";
import { LiveDevelopmentPorts } from "../../apps/client/src/data/live-development-ports";
import type { VerifiedServerSnapshot } from "../../apps/client/src/data/server-discovery";

const threadId = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const machineId = "writer";
const target = { threadId, machineId };
const at = 100_000;
// The writer clock is slightly ahead of the client on this low-latency peer.
const listener = { listener: portHandle(), port: 5173, expiresAt: at + PORT_REQUEST_MS + 250 };
const stream = { id: portHandle(), listener: listener.listener, expiresAt: at + PORT_STREAM_MS + 250 };

function fixture(current = true) {
  let now = at;
  let opening = false;
  let snapshot: VerifiedServerSnapshot | undefined;
  const sent: { id: string; body: PortBody }[] = [];
  const ports = new LiveDevelopmentPorts({
    current: (scope) => current && !opening && scope.threadId === threadId && scope.machineId === machineId,
    send: (_scope, id, body) => { sent.push({ id, body }); return true; },
    open: async (raw, invalidFrame) => {
      const { sender, body, signed, invalid } = raw as { sender: string; body: PortBody; signed: boolean; invalid?: boolean };
      if (!signed) throw new Error("bad signature");
      if (invalid) {
        opening = true;
        try {
          invalidFrame(sender, body);
          throw new Error("invalid authenticated frame");
        } finally { opening = false; }
      }
      return { sender, body };
    },
  }, () => now);
  const close = ports.watch(target, next => { snapshot = next; });
  const receive = (body: PortBody, sender = machineId, signed = true, invalid = false) =>
    ports.receive({ cmd: { from: sender }, sender, body, signed, invalid });
  const reply = (result: Partial<PortReply>, replyTo = sent.at(-1)!.id) =>
    receive({ op: "port_reply", thread: threadId, replyTo, ...result } as PortReply);
  const offered = async () => {
    await reply({ listeners: [listener] });
    // Complete the verified list's publication after the authenticated reply.
    await Promise.resolve();
    expect(snapshot?.listeners).toEqual([listener]);
  };
  return { ports, sent, snapshot: () => snapshot, close, receive, reply, offered,
    expire: () => { now += 12_000; },
    invalidate: () => { current = false; ports.recheck(); },
    authorize: () => { current = true; ports.recheck(); } };
}

test("uses only the selected verified writer's exact live offer, then invalidates it on stop", async () => {
  const f = fixture();
  try {
    const list = f.sent[0]!;
    expect(list.body).toEqual({ op: "ports_list", thread: threadId });
    const offered: PortReply = { op: "port_reply", thread: threadId, replyTo: list.id, listeners: [listener] };
    await f.receive(offered, "other writer");
    await f.receive(offered, machineId, false);
    await f.receive({ ...offered, thread: "different thread" });
    await f.reply({ listeners: [listener] }, "unknown");
    expect(f.snapshot()).toBeUndefined();
    await f.offered();
    await expect(f.ports.stop({ ...target, machineId: "other writer" }, listener)).rejects.toMatchObject({ code: "stale" });
    await expect(f.ports.stop(target, { ...listener, port: 9000 })).rejects.toMatchObject({ code: "stale" });
    expect(f.sent).toHaveLength(1);
    const stopped = f.ports.stop(target, listener);
    expect(f.sent[1]?.body).toEqual({ op: "port_stop", thread: threadId, listener: listener.listener, expiresAt: listener.expiresAt });
    await f.reply({ stopped: true });
    await stopped;
    expect(f.snapshot()).toBeUndefined();
    expect(f.sent[2]?.body).toEqual({ op: "ports_list", thread: threadId });
  } finally { f.close(); }
});

test("reads one fixed root HTTP request, acknowledges accepted bytes, and returns inert text", async () => {
  const f = fixture();
  try {
    await f.offered();
    const preview = f.ports.preview(target, listener);
    const request = f.sent.at(-1)!;
    await f.reply({ stream: { ...stream, listener: portHandle() } });
    expect(f.sent.at(-1)).toEqual(request);
    await f.reply({ stream }, request.id);
    await Promise.resolve();
    const sent = f.sent.at(-1)?.body as PortFrame;
    expect(sent.kind).toBe("data");
    if (sent.kind !== "data") throw new Error("expected HTTP request");
    expect(new TextDecoder().decode(fromB64u(sent.data))).toStartWith("GET / HTTP/1.0\r\nHost: localhost:5173\r\n");

    const handle = { op: "port_stream", thread: threadId, listener: listener.listener, stream: stream.id } as const;
    await f.receive({ ...handle, seq: 0, kind: "ack", ack: 0 });
    expect(f.sent.at(-1)?.body).toMatchObject({ seq: 1, kind: "fin" });
    const script = "<script>ignored as text</script>";
    const http = `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${script.length}\r\n\r\n${script}`;
    const frame = { ...handle, seq: 1, kind: "data", data: b64u(new TextEncoder().encode(http)) } as const;
    await f.receive(frame);
    expect(f.sent.at(-1)?.body).toMatchObject({ seq: 2, kind: "ack", ack: 1 });
    await f.receive(frame);
    expect(f.sent.at(-1)?.body).toMatchObject({ seq: 2, kind: "ack", ack: 1 });
    await f.receive({ ...handle, seq: 2, kind: "fin" });
    expect(await preview).toBe(`HTTP/1.1 200 OK\n\n${script}`);
  } finally { f.close(); }
});

test("rejects expired offers, and discards pending results when the writer changes", async () => {
  const f = fixture();
  try {
    await f.offered();
    const preview = f.ports.preview(target, listener);
    const denied = preview.catch((error: unknown) => error);
    f.invalidate();
    await f.reply({ stream });
    expect(await denied).toHaveProperty("code", "unavailable");
    expect(f.sent.some(({ body }) => body.op === "port_stream")).toBe(false);
  } finally { f.close(); }

  const g = fixture();
  try {
    await g.offered();
    g.expire();
    await expect(g.ports.preview(target, listener)).rejects.toMatchObject({ code: "stale" });
    expect(g.sent).toHaveLength(1);
  } finally { g.close(); }
});

test("a stop fences the in-flight discovery before requesting its replacement", async () => {
  const f = fixture();
  try {
    await f.offered();
    // Let the next poll send, but defer its reply until after the stop and replacement list.
    await Bun.sleep(3_050);
    const before = f.sent.at(-1)!;
    expect(before.body).toEqual({ op: "ports_list", thread: threadId });
    const stopped = f.ports.stop(target, listener);
    await f.reply({ stopped: true });
    await stopped;
    const after = f.sent.at(-1)!;
    expect(after.body).toEqual({ op: "ports_list", thread: threadId });
    expect(after.id).not.toBe(before.id);
    await f.reply({ listeners: [] }, after.id);
    await f.reply({ listeners: [listener] }, before.id);
    expect(f.snapshot()?.listeners).toEqual([]);
  } finally { f.close(); }
});

test("closes the writer lease after the verifier releases its signing lock", async () => {
  const f = fixture();
  try {
    await f.offered();
    const result = f.ports.preview(target, listener).catch((error: unknown) => error);
    await f.reply({ stream });
    await Promise.resolve();
    await f.receive({ op: "port_stream", thread: threadId, stream: stream.id,
      listener: listener.listener, kind: "ack", ack: 0, seq: 0 }, machineId, true, true);
    expect(await result).toHaveProperty("code", "invalid");
    expect(f.sent.at(-1)?.body).toMatchObject({ op: "port_stream", kind: "close", stream: stream.id });
  } finally { f.close(); }
});

test("a selection waiting for its verified writer grant resumes discovery after grant replay", async () => {
  const f = fixture(false);
  try {
    f.invalidate(); // Another grant arrives first.
    expect(f.sent).toHaveLength(0);
    f.authorize();
    expect(f.sent.at(-1)?.body).toEqual({ op: "ports_list", thread: threadId });
    await f.offered();
  } finally { f.close(); }
});
