import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  addEntry, buildCommand, buildPortMessage, createAccount, createDevice, deviceSigner,
  genesisEntry, joinRequest, newThread, openPortMessage, type DeviceIdentity,
} from "@bosun/identity";
import { b64u, directId, fromB64u, MAX_PORT_FRAME_BYTES, type PortBody, type PortReply } from "@bosun/protocol";
import type { DirectIngress } from "../direct-lan.ts";
import { MachineIdentity } from "../identity.ts";
import { DevPorts } from "./service.ts";
import { capturePortLaunch, discoverPorts, linuxTable, stopPortGroup, verifyPort } from "./system.ts";

const ECHO = `
import { createServer } from "node:net";
const server = createServer({allowHalfOpen: true}, socket => {
  socket.on("error", () => {});
  socket.on("data", bytes => socket.write(bytes));
  socket.on("end", () => socket.end("final bytes"));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
process.on("SIGUSR2", () => server.close(() => console.log("listener closed")));
setInterval(() => {}, 60_000);
`;

async function launchServer(isolated = false) {
  const argv = [process.execPath, "-e", ECHO];
  if (isolated) argv.unshift("/usr/bin/setsid");
  const parentSource = `
    const child = Bun.spawn(${JSON.stringify(argv)}, { stdout: "inherit", stderr: "inherit" });
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    process.on("SIGUSR2", () => child.kill("SIGUSR2"));
    await child.exited;
  `;
  const root = Bun.spawn([process.execPath, "-e", parentSource], { stdout: "pipe", stderr: "inherit" });
  const output = root.stdout.getReader();
  try {
    const read = await output.read();
    const port = Number(new TextDecoder().decode(read.value).trim());
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("fixture did not announce a port");
    return { root, port, launch: capturePortLaunch(root.pid, "fixture_gen")! };
  } catch (error) {
    root.kill();
    throw error;
  } finally {
    output.releaseLock();
  }
}

async function take<T>(values: T[], predicate: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 240; i++) {
    const index = values.findIndex(predicate);
    if (index !== -1) return values.splice(index, 1)[0]!;
    await Bun.sleep(15);
  }
  throw new Error("expected port message did not arrive");
}

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "scopes discovery, open and stop to one client, writer, thread and OS listener; streams with credit",
  async () => {
    const fixture = await launchServer();
    const outside = await launchServer();
    const db = new Database(":memory:");
    const { keys } = createAccount();
    const controller = createDevice("client");
    const observer = createDevice("client");
    const writer = createDevice("machine");
    const identity = new MachineIdentity(writer, keys.account, db);
    identity.extendList([genesisEntry(keys, joinRequest(controller, keys.account), 1)]);
    identity.extendList([addEntry(identity.list, deviceSigner(controller), joinRequest(writer, keys.account), 2)]);
    identity.extendList([addEntry(identity.list, deviceSigner(controller), joinRequest(observer, keys.account), 3)]);

    const { thread } = newThread(keys.account, writer.device);
    const other = newThread(keys.account, writer.device).thread;
    const packets: PortBody[] = [];
    let launch: typeof fixture.launch | undefined = fixture.launch;
    let clockOffset = 0;
    const now = () => Date.now() + clockOffset;
    const service = new DevPorts({
      identity, now, ownsThread: id => id === thread || id === other,
      launches: () => launch ? new Map([[thread, launch]]) : new Map(),
      launch: id => id === thread ? launch : undefined,
      send: text => {
        const raw = JSON.parse(text);
        const me = raw.cmd.to === controller.device ? controller : observer;
        expect(Object.keys(raw)).toEqual(["v", "t", "cmd"]);
        expect(raw.cmd).not.toHaveProperty("port");
        packets.push(openPortMessage(raw, identity.list, me).body);
        return true;
      },
    });
    const send = async (body: PortBody, from: DeviceIdentity = controller, id = directId(), route?: DirectIngress) => {
      await service.receive(JSON.parse(buildPortMessage(identity.list, from, writer.device, body, id)), route);
      return id;
    };
    const result = async (replyTo: string) => await take(packets,
      m => m.op === "port_reply" && m.replyTo === replyTo) as PortReply;
    try {
      await service.refresh();
      const listed = await result(await send({ op: "ports_list", thread }));
      expect(listed).toMatchObject({ listeners: [{ port: fixture.port }] });
      if (!("listeners" in listed)) throw new Error("missing inventory");
      const { listener } = listed.listeners[0]!;
      expect(await result(await send({ op: "ports_list", thread: other }))).toMatchObject({ listeners: [] });
      const expiresAt = now() + 4000;
      const scoped = { op: "port_open", thread, listener, expiresAt } as const;
      expect(await result(await send({ ...scoped, thread: other }))).toMatchObject({ error: "denied" });
      expect(await result(await send(scoped, observer))).toMatchObject({ error: "denied" });
      expect(await result(await send({ ...scoped, op: "port_stop" }, observer))).toMatchObject({ error: "denied" });
      expect(await result(await send({ ...scoped, op: "port_stop" }))).toMatchObject({ error: "unavailable" });
      const arbitrary = buildCommand({ list: identity.list, from: controller, to: writer.device, id: directId(),
        body: { ...scoped, port: outside.port, host: "127.0.0.1", pid: outside.root.pid } });
      await service.receive({ v: 0, t: "device_direct", cmd: arbitrary });
      expect(packets).toEqual([]);
      expect(outside.root.exitCode).toBeNull();

      const requestId = directId();
      let scannedDuringProof = false;
      let acceptedSocketVisible = false;
      const proof = spyOn(service as unknown as { verify: typeof verifyPort }, "verify")
        .mockImplementation(async (target, peer) => {
          if (peer === undefined || acceptedSocketVisible) return verifyPort(target, peer);
          if (scannedDuringProof) return false;
          scannedDuringProof = true;
          await service.refresh();
          acceptedSocketVisible = true;
          return false;
        });
      try {
        const first = send(scoped, controller, requestId);
        await send(scoped, controller, requestId);
        await first;
      } finally {
        proof.mockRestore();
      }
      expect(scannedDuringProof).toBe(true);
      const accepted = await result(requestId);
      await send(scoped, controller, requestId);
      expect(packets.some(packet => packet.op === "port_reply" && packet.replyTo === requestId)).toBe(false);
      if (!("stream" in accepted)) throw new Error(`port open failed: ${JSON.stringify(accepted)}`);
      const base = { op: "port_stream", thread, listener, stream: accepted.stream.id } as const;
      const bytes = new Uint8Array(MAX_PORT_FRAME_BYTES).fill(42);
      await send({ ...base, kind: "data", data: b64u(bytes), seq: 0 });
      await take(packets, m => m.op === "port_stream" && m.kind === "ack" && m.ack === 0);
      const echo = await take(packets, m => m.op === "port_stream" && m.kind === "data");
      if (echo.op !== "port_stream" || echo.kind !== "data") throw new Error("missing stream data");
      expect(fromB64u(echo.data)).toEqual(bytes);
      await send({ ...base, kind: "data", data: b64u(bytes), seq: 1 });
      await take(packets, m => m.op === "port_stream" && m.kind === "ack" && m.ack === 1);
      expect(packets.some(m => m.op === "port_stream" && m.kind === "data")).toBe(false);
      await send({ ...base, kind: "ack", ack: echo.seq, seq: 2 });
      const second = await take(packets, m => m.op === "port_stream" && m.kind === "data");
      if (second.op !== "port_stream" || second.kind !== "data") throw new Error("missing second stream frame");
      expect(fromB64u(second.data)).toEqual(bytes);
      await send({ ...base, kind: "ack", ack: second.seq, seq: 3 });
      await send({ ...base, kind: "fin", seq: 4 });
      const finalData = await take(packets, m => m.op === "port_stream" && m.kind === "data");
      if (finalData.op !== "port_stream" || finalData.kind !== "data") throw new Error("missing final frame");
      expect(new TextDecoder().decode(fromB64u(finalData.data))).toBe("final bytes");
      await Bun.sleep(75);
      expect(packets.some(m => m.op === "port_stream" && (m.kind === "close" || m.kind === "fin"))).toBe(false);
      await send({ ...base, kind: "ack", ack: finalData.seq, seq: 5 });
      await take(packets, m => m.op === "port_stream" && m.kind === "fin");

      const reopening = { ...scoped, expiresAt: now() + 4000 };
      expect(await result(await send(reopening))).toHaveProperty("stream");
      expect(service.hasTunnel(thread)).toBe(true);
      service.peerConnectionChanged(controller.device);
      expect(service.hasTunnel(thread)).toBe(false);
      expect(await result(await send(reopening))).toMatchObject({ error: "denied" });
      expect(await result(await send({ ...reopening, op: "port_stop" }))).toMatchObject({ error: "denied" });

      const relisted = await result(await send({ op: "ports_list", thread }));
      if (!("listeners" in relisted)) throw new Error("missing inventory after reconnect");
      const fresh = relisted.listeners[0]!;
      expect(fresh.listener).not.toBe(listener);
      expect(fresh.port).toBe(fixture.port);
      const freshOpen = { ...scoped, listener: fresh.listener, expiresAt: now() + 4000 };
      expect(await result(await send(freshOpen))).toHaveProperty("stream");
      launch = undefined;
      await service.refresh();
      launch = fixture.launch;
      expect(await result(await send(freshOpen))).toMatchObject({ error: "denied" });
      expect(await result(await send({ ...freshOpen, op: "port_stop" }))).toMatchObject({ error: "denied" });
      await service.refresh();
      const renewed = await result(await send({ op: "ports_list", thread }));
      if (!("listeners" in renewed)) throw new Error("missing refreshed inventory");
      clockOffset = 11_000;
      expect(await result(await send({ ...scoped, listener: renewed.listeners[0]!.listener, expiresAt: now() + 4000 })))
        .toMatchObject({ error: "denied" });

      const listing = await result(await send({ op: "ports_list", thread }));
      if (!("listeners" in listing)) throw new Error("missing preview offer");
      const offer = listing.listeners[0]!;
      const start = { op: "port_preview_start", thread, listener: offer.listener, expiresAt: now() + 4000 } as const;
      const startId = await send(start);
      const started = await result(startId);
      if (!("preview" in started)) throw new Error("missing preview lease");
      const preview = started.preview.id;
      expect(started.preview.listener).toBe(offer.listener);
      expect(started.preview.hostFamily).toBe("ipv4");
      await send(start, controller, startId);
      expect(packets.some(packet => packet.op === "port_reply" && packet.replyTo === startId)).toBe(false);
      expect(await result(await send(start))).toMatchObject({ error: "busy" });
      clockOffset += 11_000;
      const connect = { op: "port_preview_connect", thread, preview, expiresAt: now() + 4000 } as const;
      expect(await result(await send(connect, observer))).toMatchObject({ error: "denied" });
      expect(await result(await send({ ...connect, thread: other }))).toMatchObject({ error: "denied" });
      const connectedId = await send(connect);
      const firstStream = await result(connectedId);
      expect(firstStream).toMatchObject({ stream: { listener: offer.listener, expiresAt: started.preview.expiresAt } });
      await send(connect, controller, connectedId);
      expect(packets.some(packet => packet.op === "port_reply" && packet.replyTo === connectedId)).toBe(false);
      const secondStream = await result(await send(connect));
      if (!("stream" in firstStream) || !("stream" in secondStream)) throw new Error("missing preview streams");
      expect(await result(await send(connect))).toMatchObject({ error: "busy" });
      const close = { ...connect, op: "port_preview_close" } as const;
      expect(await result(await send(close))).toMatchObject({ closed: true });
      for (const { stream } of [firstStream, secondStream]) {
        await take(packets, packet => packet.op === "port_stream" && packet.kind === "close" && packet.stream === stream.id);
      }
      expect(await result(await send(close))).toMatchObject({ closed: true });
      expect(service.hasTunnel(thread)).toBe(false);
      expect(await result(await send(connect))).toMatchObject({ error: "stale" });

      const freshList = await result(await send({ op: "ports_list", thread }));
      if (!("listeners" in freshList)) throw new Error("missing replacement offer");
      const freshStart = { ...start, listener: freshList.listeners[0]!.listener, expiresAt: now() + 4000 };
      const freshPreview = await result(await send(freshStart));
      if (!("preview" in freshPreview)) throw new Error("missing second preview lease");
      const pendingConnect = { ...connect, preview: freshPreview.preview.id, expiresAt: now() + 4000 };
      const verifying = Promise.withResolvers<void>();
      const unblock = Promise.withResolvers<boolean>();
      const blockedProof = spyOn(service as unknown as { verify: typeof verifyPort }, "verify").mockImplementation(() => {
        verifying.resolve();
        return unblock.promise;
      });
      try {
        const pending = send(pendingConnect);
        await verifying.promise;
        service.peerConnectionChanged(controller.device);
        unblock.resolve(true);
        expect(await result(await pending)).toMatchObject({ error: "stale" });
        expect(service.hasTunnel(thread)).toBe(false);
      } finally {
        unblock.resolve(false);
        blockedProof.mockRestore();
      }
      expect(await result(await send(pendingConnect))).toMatchObject({ error: "stale" });

      const directPackets: PortBody[] = [];
      let selected: string | undefined;
      const route: DirectIngress = {
        path: "fixture-private",
        select: device => { selected = device; },
        isSelected: device => selected === device,
        send: text => {
          directPackets.push(openPortMessage(JSON.parse(text), identity.list, controller).body);
          return true;
        },
      };
      const requestDirect = async (body: PortBody) => {
        const id = await send(body, controller, directId(), route);
        const reply = directPackets.find((packet): packet is PortReply => packet.op === "port_reply" && packet.replyTo === id);
        expect(packets.some(packet => packet.op === "port_reply" && packet.replyTo === id)).toBe(false);
        return reply;
      };
      const directList = await requestDirect({ op: "ports_list", thread });
      if (!directList || !("listeners" in directList)) throw new Error("missing direct inventory");
      const directStart = await requestDirect({ ...start, listener: directList.listeners[0]!.listener, expiresAt: now() + 4000 });
      if (!directStart || !("preview" in directStart)) throw new Error("missing direct preview");
      const directConnect = { ...connect, preview: directStart.preview.id, expiresAt: now() + 4000 };
      const directStream = await requestDirect(directConnect);
      if (!directStream || !("stream" in directStream)) throw new Error("missing direct stream");
      const frame = { ...base, listener: directStream.stream.listener, stream: directStream.stream.id } as const;
      await send({ ...frame, kind: "data", data: b64u(bytes), seq: 0 }, controller, directId(), route);
      await take(directPackets, packet => packet.op === "port_stream" && packet.kind === "ack");
      const data = await take(directPackets, packet => packet.op === "port_stream" && packet.kind === "data");
      if (data.op !== "port_stream" || data.kind !== "data") throw new Error("missing direct stream data");
      expect(fromB64u(data.data)).toEqual(bytes);
      expect(await requestDirect({ ...directConnect, op: "port_preview_close" })).toMatchObject({ closed: true });
      await take(directPackets, packet => packet.op === "port_stream" && packet.kind === "close");
      expect(packets.some(packet => packet.op === "port_stream" && packet.stream === frame.stream)).toBe(false);
      expect(service.hasTunnel(thread)).toBe(false);
    } finally {
      service.stop();
      fixture.root.kill();
      outside.root.kill();
      await Promise.all([fixture.root.exited, outside.root.exited]);
      db.close();
    }
  }, 12_000,
);

test.skipIf(process.platform !== "linux")("stops an isolated Linux fixture group through verified pidfds", async () => {
  const fixture = await launchServer(true);
  try {
    const listeners = await discoverPorts(new Map([["fixture", fixture.launch]]));
    const listener = listeners.get("fixture")?.find(row => row.port === fixture.port);
    if (!listener) throw new Error("missing discovered Linux fixture listener");
    expect(await stopPortGroup(listener, () => true)).toBe(true);
    expect(await fixture.root.exited).toBe(0);
  } finally {
    fixture.root.kill();
  }
});

test.skipIf(process.platform !== "linux")("rechecks the selected listener after pinning the group", async () => {
  const fixture = await launchServer(true);
  try {
    const listeners = await discoverPorts(new Map([["fixture", fixture.launch]]));
    const listener = listeners.get("fixture")?.find(row => row.port === fixture.port);
    if (!listener) throw new Error("missing discovered Linux fixture listener");
    let checks = 0;
    const stopped = await stopPortGroup(listener, () => true, async target => {
      if (++checks === 2) {
        const output = fixture.root.stdout.getReader();
        try {
          fixture.root.kill("SIGUSR2");
          expect(new TextDecoder().decode((await output.read()).value).trim()).toBe("listener closed");
        } finally {
          output.releaseLock();
        }
      }
      return verifyPort(target);
    });
    expect(stopped).toBe(false);
    expect(checks).toBe(2);
    expect(fixture.root.exitCode).toBeNull();
  } finally {
    fixture.root.kill();
    await fixture.root.exited;
  }
});

test("Linux discovery keeps IPv4 rows when the optional IPv6 table is absent", async () => {
  const enoent = Object.assign(new Error("missing table"), { code: "ENOENT" });
  const rows = await linuxTable(async path => {
    if (path.endsWith("/tcp6")) throw enoent;
    return "header\n0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 123\n";
  });
  expect(rows.get("123")).toEqual({ key: "123", address: "127.0.0.1", port: 8080, peer: 0 });
  await expect(linuxTable(async () => { throw enoent; })).rejects.toBe(enoent);
});

test.skipIf(!["darwin", "linux"].includes(process.platform))("discovery denies a stale launch start identity", async () => {
  const { root, launch, port } = await launchServer();
  try {
    expect((await discoverPorts(new Map([["thread", launch]]))).get("thread")?.map(row => row.port)).toContain(port);
    const stale = { ...launch, start: "recycled-process" };
    expect((await discoverPorts(new Map([["thread", stale]]))).size).toBe(0);
  } finally {
    root.kill("SIGTERM");
    await root.exited;
  }
});
