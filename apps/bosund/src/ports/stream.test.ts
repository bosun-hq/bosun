import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { b64u, fromB64u, MAX_PORT_FRAME_BYTES, type PortFrame } from "@bosun/protocol";
import { until } from "../testing/e2e.ts";
import { PortStream } from "./stream.ts";

test("drains a large HTTP response one frame per ACK before sending FIN", async () => {
  const body = new Uint8Array(1024 * 1024).map((_, index) => 65 + index % 26);
  const head = new TextEncoder().encode("HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\n");
  const response = new Uint8Array(head.length + body.length);
  response.set(head);
  response.set(body, head.length);

  let upstream: Socket | undefined;
  const server = createServer({ allowHalfOpen: true }, socket => {
    upstream = socket;
    socket.on("error", () => {});
    socket.once("end", () => socket.write(response));
    socket.resume();
  });
  server.listen(0, "127.0.0.1");
  let stream: PortStream | undefined;
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP fixture");
    const owner = { pid: process.pid, parent: process.ppid, group: 0, start: "fixture" };
    const scope = { thread: "fixture-thread", listener: "fixture-listener", stream: "fixture-stream" };
    const frames: PortFrame[] = [];
    const expiry = Date.now() + 10_000;
    const active = stream = new PortStream(
      { key: "fixture", address: "127.0.0.1", port: address.port, peer: 0, owner, root: owner },
      "fixture-client", scope.thread, scope.listener, scope.stream, expiry, Date.now,
      () => true, frame => { frames.push(frame); return String(frame.seq); }, () => {},
    );
    expect(await active.connect(expiry)).toBe(true);
    active.start("fixture-connect");
    active.receive({ op: "port_stream", ...scope, seq: 0, kind: "data",
      data: b64u(new TextEncoder().encode("GET / HTTP/1.0\r\n\r\n")) });
    await until(() => frames.length > 0);
    expect(frames.shift()).toMatchObject({ kind: "ack", ack: 0 });
    active.receive({ op: "port_stream", ...scope, seq: 1, kind: "fin" });

    await until(() => frames.length > 0);
    // Let the single upstream write put pressure on the socket while withholding credit.
    await Bun.sleep(50);
    expect(frames.map(frame => frame.kind)).toEqual(["data"]);

    let seq = 2;
    let remaining = response;
    while (remaining.length) {
      await until(() => frames.length > 0);
      const frame = frames.shift();
      if (frame?.kind !== "data") throw new Error("Expected the next response frame, received " + frame?.kind);
      const bytes = fromB64u(frame.data);
      expect(bytes.length).toBeLessThanOrEqual(MAX_PORT_FRAME_BYTES);
      expect(bytes).toEqual(remaining.subarray(0, bytes.length));
      remaining = remaining.subarray(bytes.length);
      active.receive({ op: "port_stream", ...scope, seq: seq++, kind: "ack", ack: frame.seq });
    }
    upstream?.end();
    await until(() => frames.length > 0);
    expect(frames.map(frame => frame.kind)).toEqual(["fin"]);
  } finally {
    stream?.close(false);
    upstream?.destroy();
    server.close();
  }
});
