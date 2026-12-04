import { expect, test } from "bun:test";
import { addEntry, buildCommand, buildPortMessage, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, openPortMessage } from "@bosun/identity";
import { b64u, directId, portHandle, type PortBody, type PortFrame } from "@bosun/protocol";
import { LiveDevelopmentPorts } from "../../apps/client/src/data/live-development-ports";
import { allowsNavigation, selectDevelopmentPreview, type HostRequest, type HostResponse } from "../../apps/client/src/data/preview-bridge";
import type { VerifiedServerSnapshot } from "../../apps/client/src/data/server-discovery";
import { until } from "../../apps/bosund/src/testing/e2e";

const encoder = new TextEncoder();
const response = encoder.encode("HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\ndemo");
const threadId = "thr_" + "a".repeat(26);
const origin = "http://127.0.0.1:49494";
const request = (host = "127.0.0.1:5173") =>
  encoder.encode(`GET / HTTP/1.0\r\nHost: ${host}\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n`);

function setup(config: { renderer?: boolean; hint?: unknown; leaseMs?: number; busy?: boolean; hold?: boolean; holdFirstStart?: boolean; advertised?: boolean;
  now?: () => number; onClose?: () => void } = {}) {
  const { keys: account } = createAccount();
  const client = createDevice("client"), writer = createDevice("machine"), foreign = createDevice("machine");
  const list = new DeviceList(account.account);
  list.append(genesisEntry(account, joinRequest(client, account.account), Date.now()));
  for (const machine of [writer, foreign]) {
    list.append(addEntry(list, deviceSigner(client), joinRequest(machine, account.account), Date.now()));
  }
  const target = { threadId, machineId: writer.device };
  const listener = { listener: portHandle(), port: 5173, expiresAt: Date.now() + 9500 };
  const stream = portHandle(), preview = portHandle(), nextPreview = portHandle();
  let snapshot: VerifiedServerSnapshot | undefined;
  let handler: ((request: HostRequest) => Promise<HostResponse>) | undefined;
  let online = true;
  let starts = 0, opens = 0, held = "", heldStart = "";
  const sent: { id: string; body: PortBody }[] = [];
  const rawRequests: string[] = [];
  const ends: string[] = [];
  const feed = (body: PortBody, sender = writer) =>
    ports.receive(JSON.parse(buildPortMessage(list, sender, client.device, body)));
  const feedInvalid = (id: string, hostFamily: unknown, sender = writer) =>
    ports.receive({ v: 0, t: "device_direct", cmd: buildCommand({ list, from: sender, to: client.device, id: directId(),
      body: { op: "port_reply", thread: threadId, replyTo: id, preview: { id: preview, listener: listener.listener,
        expiresAt: Date.now() + 5000, ...(hostFamily !== undefined && { hostFamily }) } } }) });
  const answer = (id: string, result: Record<string, unknown>) =>
    feed({ ...result, op: "port_reply", thread: threadId, replyTo: id } as PortBody);
  const startReply = (replyTo: string, id: string, sender = writer, offer = listener.listener) =>
    feed({ op: "port_reply", thread: threadId, replyTo, preview: { id, listener: offer,
      expiresAt: Date.now() + (config.leaseMs ?? 6000), hostFamily: config.hint === "ipv6" ? "ipv6" : "ipv4" } }, sender);
  const frame = (value: { seq: number } & Pick<PortFrame, "kind"> & { ack?: number; data?: string }) =>
    feed({ op: "port_stream", thread: threadId, listener: listener.listener, stream, ...value } as PortFrame);
  const ports = new LiveDevelopmentPorts({
    current: scope => online && scope.threadId === threadId && scope.machineId === writer.device,
    previews: () => config.advertised !== false,
    open: async (raw, badFrame, badPreview) => openPortMessage(raw, list, client, badFrame, badPreview),
    send: (_target, id, body) => {
      sent.push({ id, body });
      queueMicrotask(() => {
        switch (body.op) {
          case "ports_list": void answer(id, { listeners: [listener] }); break;
          case "port_preview_start": {
            starts++;
            if (config.holdFirstStart && starts === 1) {
              heldStart = id;
            } else if (Object.hasOwn(config, "hint") && config.hint !== "ipv4" && config.hint !== "ipv6") {
              void feedInvalid(id, config.hint);
            } else void startReply(id, starts === 1 ? preview : nextPreview);
            break;
          }
          case "port_preview_connect":
            opens++;
            if (config.hold) held = id;
            else if (config.busy && opens === 1) void answer(id, { error: "busy" });
            else void answer(id, { stream: { id: stream, listener: listener.listener, expiresAt: Date.now() + 6000 } });
            break;
          case "port_preview_close":
            config.onClose?.();
            void answer(id, { closed: true });
            break;
          case "port_open":
            void answer(id, { stream: { id: stream, listener: listener.listener, expiresAt: Date.now() + 6000 } });
            break;
          case "port_stream":
            if (body.kind === "data") {
              rawRequests.push(Buffer.from(body.data, "base64url").toString());
              void frame({ seq: 0, kind: "ack", ack: body.seq });
              void frame({ seq: 0, kind: "ack", ack: body.seq }); // signed replay is inert
            }
            if (body.kind === "fin") {
              void frame({ seq: 1, kind: "data", data: b64u(response) });
              void frame({ seq: 2, kind: "fin" });
            }
            break;
        }
      });
      return true;
    },
  }, config.now ?? Date.now, {
    host: {
      async listen(value) {
        handler = value;
        return { origin, close() { handler = undefined; } };
      },
    },
    ...(config.renderer !== false && { renderer: { enforcesPreviewBoundary: true as const, available: async () => true } }),
  });
  const watch = () => {
    snapshot = undefined;
    return ports.watch(target, value => { snapshot = value; });
  };
  const stop = watch();
  return {
    ports, target, listener, ready: () => until(() => !!snapshot), stop, watch,
    start: () => ports.interactive!.connect(target, listener, reason => ends.push(reason)),
    handle: (request: HostRequest) => handler!(request), sent, rawRequests, ends,
    counts: () => ({ starts, opens }), held: () => held,
    answerHeld: () => answer(held, { stream: { id: stream, listener: listener.listener, expiresAt: Date.now() + 5000 } }),
    foreignHeld: () => feed({ op: "port_reply", thread: threadId, replyTo: held,
      stream: { id: portHandle(), listener: listener.listener, expiresAt: Date.now() + 5000 } }, foreign),
    heldStart: () => heldStart,
    answerHeldStart: () => startReply(heldStart, preview),
    malformedHeldStart: () => feedInvalid(heldStart, "automatic"),
    foreignHeldStart: () => startReply(heldStart, preview, foreign),
    wrongOfferHeldStart: () => startReply(heldStart, preview, writer, portHandle()),
    preview, nextPreview,
    offline() { online = false; ports.recheck(); },
  };
}

test("verified preview starts once, retries busy, ACKs writer frames, and closes explicitly", async () => {
  const f = setup({ busy: true });
  try {
    await f.ready();
    const connection = await f.start();
    expect(connection.hostFamily).toBe("ipv4");
    expect(await connection.exchange(request(), { maxBytes: 4096, signal: new AbortController().signal })).toEqual(response);
    expect(f.counts()).toEqual({ starts: 1, opens: 2 });
    expect(f.sent.filter(({ body }) => body.op === "port_stream" && body.kind === "ack")).toHaveLength(1);
    connection.close();
    expect(f.sent.filter(({ body }) => body.op === "port_preview_close")).toHaveLength(1);
    expect(f.ends).toEqual([]);
  } finally { f.stop(); }
});

test("a late signed start reply after deselection closes only its original preview lease", async () => {
  const f = setup({ holdFirstStart: true });
  try {
    await f.ready();
    const first = f.start().catch(error => error);
    await until(() => !!f.heldStart());
    f.stop();
    expect((await first).code).toBe("unavailable");

    // A delayed reply may arrive after a newer selection has already opened its own lease.
    f.watch();
    await f.ready();
    const second = await f.start();
    const closed = () => f.sent.flatMap(({ body }) => body.op === "port_preview_close" ? [body.preview] : []);
    await f.foreignHeldStart();
    await f.wrongOfferHeldStart();
    expect(closed()).toEqual([]);
    await f.answerHeldStart();
    await f.answerHeldStart();
    expect(closed()).toEqual([f.preview]);
    expect(await second.exchange(request(), { maxBytes: 4096, signal: new AbortController().signal })).toEqual(response);
    second.close();
    expect(closed()).toEqual([f.preview, f.nextPreview]);
  } finally {
    f.ports.disconnect();
  }
});

test("a signed start reply after the last watcher leaves is closed while the writer route remains available", async () => {
  const f = setup({ holdFirstStart: true });
  try {
    await f.ready();
    const start = f.start().catch(error => error);
    await until(() => !!f.heldStart());
    f.stop();
    expect((await start).code).toBe("unavailable");
    await f.answerHeldStart();
    expect(f.sent.map(({ body }) => body).filter(body => body.op === "port_preview_close"))
      .toEqual([expect.objectContaining({ thread: f.target.threadId, preview: f.preview })]);
  } finally {
    f.ports.disconnect();
  }
});

for (const hint of ["valid", "malformed"] as const) {
  test(`a signed start with a ${hint} hint at the deadline releases its lease before the timer runs`, async () => {
    let now = Date.now();
    const f = setup({ holdFirstStart: true, now: () => now });
    try {
      await f.ready();
      const start = f.start().catch(error => error);
      await until(() => !!f.heldStart());
      // Advance only the client's clock, leaving the actual timeout callback pending.
      now = f.listener.expiresAt;
      const reply = hint === "valid" ? f.answerHeldStart : f.malformedHeldStart;
      await reply();
      await reply();
      expect(f.sent.flatMap(({ body }) => body.op === "port_preview_close" ? [body.preview] : []))
        .toEqual([f.preview]);
      expect((await start).code).toBe("timeout");
    } finally {
      f.ports.disconnect();
    }
  });

  test(`deselection during deadline cleanup of a ${hint} hint does not close the lease twice`, async () => {
    let now = Date.now();
    const f = setup({ holdFirstStart: true, now: () => now, onClose: () => f.stop() });
    try {
      await f.ready();
      const start = f.start().catch(error => error);
      await until(() => !!f.heldStart());
      now = f.listener.expiresAt;
      const reply = hint === "valid" ? f.answerHeldStart : f.malformedHeldStart;
      await reply();
      expect((await start).code).toBe("timeout");
      await reply();
      expect(f.sent.flatMap(({ body }) => body.op === "port_preview_close" ? [body.preview] : []))
        .toEqual([f.preview]);
    } finally {
      f.ports.disconnect();
    }
  });
}

test("signed lease selects one IPv6 Host and keeps its authorization outside URL and cookies", async () => {
  const f = setup({ hint: "ipv6" });
  try {
    await f.ready();
    const selection = await selectDevelopmentPreview(f.ports, f.target, f.listener);
    if (selection.mode !== "interactive") throw new Error("expected interactive lease");
    const bridge = selection.session;
    expect(bridge.url).toBe(origin + "/");
    for (const url of ["file:///private", "data:text/html,test", "blob:" + origin, "http://127.0.0.1:1/"]) {
      expect(allowsNavigation(url, origin)).toBe(false);
      expect(bridge.rendererHeaders(url, "GET")).toBeUndefined();
    }
    expect(bridge.rendererHeaders(bridge.url, "POST")).toBeUndefined();
    const permit = bridge.rendererHeaders(bridge.url, "GET")!;
    const request: HostRequest = { method: "GET", target: "/asset", headers: [["host", "127.0.0.1:49494"], ...permit] };
    expect((await f.handle({ ...request, headers: [...request.headers, ["cookie", "leak"]] })).status).toBe(403);
    expect((await f.handle({ ...request, target: "file:///private" })).status).toBe(400);
    expect((await f.handle({ ...request, headers: [...request.headers, ["upgrade", "websocket"]] })).status).toBe(501);
    expect((await f.handle(request)).status).toBe(200);
    expect(f.rawRequests[0]).toContain("Host: [::1]:5173\r\n");
    expect(f.rawRequests[0]).not.toContain(permit[0]![1]);
    bridge.close("tab");
  } finally { f.stop(); }
});

for (const hint of [undefined, "automatic", { address: "127.0.0.1" }]) {
  test(`a ${hint === undefined ? "missing" : "malformed"} ${hint === undefined ? "" : typeof hint + " "}hint closes the signed lease before snapshot selection`, async () => {
    const f = setup({ hint });
    try {
      await f.ready();
      const selection = await selectDevelopmentPreview(f.ports, f.target, f.listener);
      expect(selection).toMatchObject({ mode: "snapshot" });
      expect(f.sent.map(({ body }) => body.op).slice(1, 4)).toEqual(["port_preview_start", "port_preview_close", "port_open"]);
    } finally { f.stop(); }
  });
}

test("missing renderer or verified advertisement keeps snapshots and denies lease negotiation", async () => {
  for (const config of [{ renderer: false }, { advertised: false }]) {
    const f = setup(config);
    try {
      await f.ready();
      expect(f.ports.interactive!.supports(f.target)).toBe(false);
      await expect(f.start()).rejects.toMatchObject({ code: "snapshot_required" });
      expect(f.counts().starts).toBe(0);
    } finally { f.stop(); }
  }
});

test("abort and foreign replies leave no stream open, even with a pending connect", async () => {
  const f = setup({ hold: true });
  try {
    await f.ready();
    const connection = await f.start();
    await expect(connection.exchange(request("evil.test:5173"), {
      maxBytes: 4096, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "denied" });
    const controller = new AbortController();
    const read = connection.exchange(request(), { maxBytes: 4096, signal: controller.signal });
    await until(() => !!f.held());
    await f.foreignHeld();
    expect(f.rawRequests).toHaveLength(0);
    controller.abort();
    await expect(read).rejects.toMatchObject({ code: "aborted" });
    await f.answerHeld();
    await until(() => f.sent.some(({ body }) => body.op === "port_stream" && body.kind === "close"));
    expect(f.rawRequests).toHaveLength(0);

    const pending = connection.exchange(request(), { maxBytes: 4096, signal: new AbortController().signal });
    await until(() => f.counts().opens === 2);
    f.offline();
    await expect(pending).rejects.toThrow();
    expect(f.ends).toEqual(["unavailable"]);
  } finally { f.stop(); }
});

test("lease expiry notifies once and refuses further exchanges", async () => {
  const f = setup({ leaseMs: 45 });
  try {
    await f.ready();
    const connection = await f.start();
    await until(() => f.ends.length === 1);
    await expect(connection.exchange(request(), { maxBytes: 4096, signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: "stale" });
    expect(f.ends).toEqual(["expired"]);
  } finally { f.stop(); }
});
