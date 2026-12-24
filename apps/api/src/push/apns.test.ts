import { expect, test } from "bun:test";
import { once } from "node:events";
import { connect, createServer, type ClientHttp2Session, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import { createApnsTransport, type ApnsNotification } from "./apns.ts";

async function providerIdentity() {
  // The private key exists only for this test and never leaves the process.
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
  const lines = pkcs8.match(/.{1,64}/g)!.join("\n");
  return {
    publicKey: pair.publicKey,
    config: {
      environment: "sandbox" as const,
      teamId: "0000000001",
      keyId: "0000000002",
      pem: `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`,
    },
  };
}

test("sends fixed APNs headers over HTTP/2 with a valid, cached ES256 provider identity", async () => {
  const { publicKey, config } = await providerIdentity();
  const server = createServer();
  const wire: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
  server.on("stream", (stream: ServerHttp2Stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => { body += chunk; });
    stream.on("end", () => {
      wire.push({ headers, body });
      switch (wire.length) {
        case 2:
          stream.respond({ ":status": 400 });
          stream.end(JSON.stringify({ reason: "BadDeviceToken" }));
          break;
        case 3:
          stream.respond({ ":status": 403 });
          stream.end(JSON.stringify({ reason: "InvalidProviderToken" }));
          break;
        default:
          stream.respond({ ":status": 200 });
          stream.end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const sessions: ClientHttp2Session[] = [];
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock APNs failed to bind");
    let clock = 1780000000000;
    const hosts: string[] = [];
    const send = await createApnsTransport(config, {
      now: () => clock,
      openSession(host) {
        hosts.push(host);
        const session = connect(`http://127.0.0.1:${address.port}`);
        sessions.push(session);
        return session;
      },
    });
    const notification: ApnsNotification = {
      token: "a1".repeat(32),
      topic: "dev.bosun.client.push-type.liveactivity",
      type: "liveactivity",
      priority: 5,
      body: '{"aps":{"event":"update","timestamp":1780000000,"content-state":{"sealed":"W10"}}}',
    };
    expect(await send(notification)).toEqual({ status: 200 });
    expect(await send(notification)).toEqual({ status: 400, reason: "BadDeviceToken" });
    clock += 45 * 60 * 1000;
    expect(await send(notification)).toEqual({ status: 403 });
    expect(hosts).toEqual(["https://api.sandbox.push.apple.com"]);

    const first = wire[0]!;
    expect(first.headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${notification.token}`,
      "apns-topic": notification.topic,
      "apns-push-type": "liveactivity",
      "apns-priority": "5",
      "apns-expiration": "0",
      "content-type": "application/json",
    });
    expect(first.body).toBe(notification.body);
    const bearer = first.headers.authorization!;
    expect(bearer.startsWith("bearer ")).toBe(true);
    const [head, claims, signature] = bearer.slice(7).split(".");
    expect(JSON.parse(Buffer.from(head!, "base64url").toString())).toEqual({ alg: "ES256", kid: config.keyId });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: config.teamId, iat: 1780000000 });
    const signatureBytes = Uint8Array.fromBase64(signature!, { alphabet: "base64url" });
    expect(signatureBytes.byteLength).toBe(64);
    expect(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey, signatureBytes, new TextEncoder().encode(`${head}.${claims}`),
    )).toBe(true);
    expect(wire[1]!.headers.authorization).toBe(bearer);
    expect(wire[2]!.headers.authorization).not.toBe(bearer);

    const oldSession = sessions[0]!;
    const closed = once(oldSession, "close");
    oldSession.destroy();
    await closed;
    expect(await send(notification)).toEqual({ status: 200 });
    expect(hosts).toEqual(["https://api.sandbox.push.apple.com", "https://api.sandbox.push.apple.com"]);
    expect(wire[3]!.headers.authorization).toBe(wire[2]!.headers.authorization);
  } finally {
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("rejects malformed mounted APNs identity before opening a connection", async () => {
  const { config } = await providerIdentity();
  const openSession = () => { throw new Error("Unexpected APNs connection"); };
  await expect(createApnsTransport({ ...config, keyId: "invalid" }, { openSession })).rejects.toThrow("Invalid APNs identity files");
  await expect(createApnsTransport({ ...config, pem: "" }, { openSession })).rejects.toThrow("Invalid APNs signing key file");
});

test("queues pushes when a fresh APNs connection admits one stream", async () => {
  const { config } = await providerIdentity();
  const server = createServer({ settings: { maxConcurrentStreams: 1 } });
  server.on("stream", (stream: ServerHttp2Stream) => {
    stream.resume();
    stream.on("end", () => {
      stream.respond({ ":status": 200 });
      stream.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let connection: ClientHttp2Session | undefined;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock APNs failed to bind");
    const send = await createApnsTransport(config, {
      openSession() { return connection = connect(`http://127.0.0.1:${address.port}`); },
    });
    const sends = Array.from({ length: 10 }, () => send({
      token: "a1".repeat(32), topic: "dev.bosun.client", type: "background", priority: 5,
      body: '{"aps":{"content-available":1}}',
    }));
    expect(await Promise.all(sends)).toEqual(Array.from({ length: 10 }, () => ({ status: 200 })));
  } finally {
    connection?.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("multiplexes concurrent streams and isolates single-stream errors without killing siblings", async () => {
  const { config } = await providerIdentity();
  const server = createServer({ settings: { maxConcurrentStreams: 8 } });
  let active = 0;
  let maxConcurrent = 0;
  const held: Array<() => void> = [];
  server.on("stream", (stream: ServerHttp2Stream, headers) => {
    stream.resume();
    stream.on("end", () => {
      const path = String(headers[":path"] ?? "");
      if (path.endsWith("/" + "ee".repeat(32))) {
        stream.respond({ ":status": 400 });
        stream.end("x".repeat(2048)); // exceeds MAX_APNS_RESPONSE_BYTES
        return;
      }
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      held.push(() => {
        active--;
        stream.respond({ ":status": 200 });
        stream.end();
      });
      if (held.length >= 4) {
        for (const release of held.splice(0)) release();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const sessions: ClientHttp2Session[] = [];
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock APNs failed to bind");
    const send = await createApnsTransport(config, {
      openSession() {
        const s = connect(`http://127.0.0.1:${address.port}`);
        sessions.push(s);
        return s;
      },
    });
    const base = { topic: "dev.bosun.client", type: "background" as const, priority: 5 as const, body: "{}" };
    // Prime session so remoteSettings (maxConcurrentStreams: 8) is received.
    const prime = send({ ...base, token: "00".repeat(32) });
    // Release prime once it arrives.
    while (held.length < 1) await new Promise(r => setTimeout(r, 5));
    held.shift()!();
    expect(await prime).toEqual({ status: 200 });

    // Launch 4 concurrent healthy pushes plus 1 oversized failing stream on the same session.
    const good = Array.from({ length: 4 }, (_, i) => send({ ...base, token: `0${i + 1}`.repeat(32) }));
    const bad = send({ ...base, token: "ee".repeat(32) });
    const [badResult, ...goodResults] = await Promise.allSettled([bad, ...good]);
    expect(badResult?.status).toBe("rejected");
    if (badResult?.status === "rejected") {
      expect(String(badResult.reason)).toContain("APNs request failed");
    }
    expect(goodResults).toEqual(Array.from({ length: 4 }, () => ({ status: "fulfilled", value: { status: 200 } })));
    expect(maxConcurrent).toBeGreaterThanOrEqual(4);
    expect(sessions).toHaveLength(1);
  } finally {
    for (const s of sessions) s.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
