import { afterEach, expect, test } from "bun:test";
import { ed25519PublicKey, ed25519Sign, issueRelayAccessToken, relayTransportAuthDigest } from "@bosun/crypto";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, type DeviceIdentity } from "@bosun/identity";
import { b64u, DIRECT_FLOW_READY, DIRECT_FLOW_REQUEST } from "@bosun/protocol";
import { WebSocket as NodeWebSocket } from "ws-node";
import { startLiveRelay } from "./server.ts";
import type { RelayLimits } from "./limits.ts";

const issuer = "https://account.example.test";
const origin = "wss://relay.example.test";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(limits?: Partial<RelayLimits>) {
  let at = 1_800_000_000_000;
  const key = crypto.getRandomValues(new Uint8Array(32));
  const nextKey = crypto.getRandomValues(new Uint8Array(32));
  const published = new Map([["one", ed25519PublicKey(key)], ["two", ed25519PublicKey(nextKey)]]);
  const server = await startLiveRelay({ issuer, origin, keys: published, hostname: "127.0.0.1", now: () => at, ...(limits && { limits }) });
  cleanup.push(server.stop);
  const { keys } = createAccount();
  const phone = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(phone, keys.account), 1));
  list.append(addEntry(list, deviceSigner(phone), joinRequest(machine, keys.account), 2));
  function token(device: DeviceIdentity, kid = "one") {
    const iat = Math.floor(at / 1000);
    return issueRelayAccessToken({ iss: issuer, aud: origin, account: keys.account, device: device.device, role: device.role,
      pub: b64u(device.sign.publicKey), iat, exp: iat + 120 }, kid, kid === "one" ? key : nextKey);
  }
  return { server, published, list, phone, machine, account: keys.account, token, advance: (ms: number) => { at += ms; } };
}

async function peer(f: Awaited<ReturnType<typeof fixture>>, device: DeviceIdentity, kid?: string, signWith = device,
  socket = new WebSocket(`ws://127.0.0.1:${f.server.port}/ws`)) {
  cleanup.push(() => socket.close());
  const inbox: string[] = [];
  const closed = Promise.withResolvers<number>();
  const reason = Promise.withResolvers<string>();
  socket.onclose = event => { closed.resolve(event.code); reason.resolve(event.reason); };
  socket.onmessage = event => inbox.push(String(event.data));
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject; });
  const send = (value: unknown) => socket.send(JSON.stringify(value));
  const receive = async () => {
    const deadline = performance.now() + 2000;
    while (!inbox.length && performance.now() < deadline) await Bun.sleep(1);
    const raw = inbox.shift();
    if (!raw) throw new Error("Timed out waiting for a relay frame");
    return raw;
  };
  send({ v: 0, t: "hello", mode: "device", account: f.account, device: device.device });
  const challenge = JSON.parse(await receive());
  expect(challenge).toMatchObject({ t: "challenge", relay: origin });
  const sig = ed25519Sign(signWith.sign.seed, relayTransportAuthDigest({
    account: f.account, device: device.device, relay: origin, nonce: challenge.nonce, at: challenge.at,
  }));
  send({ v: 0, t: "auth", token: f.token(device, kid), sig: b64u(sig) });
  return { send, receive, closed: closed.promise, reason: reason.promise, socket };
}

test("negotiates scoped overload and never acknowledges an unadmitted frame", async () => {
  const f = await fixture({ accountMessagesPerSecond: 8, messagesPerSecond: 100 });
  const phone = await peer(f, f.phone);
  await phone.receive();
  const machine = await peer(f, f.machine);
  await machine.receive();
  await phone.receive();
  phone.send(DIRECT_FLOW_REQUEST);
  phone.send(DIRECT_FLOW_REQUEST);
  expect(JSON.parse(await phone.receive())).toEqual(DIRECT_FLOW_READY);
  expect(JSON.parse(await phone.receive())).toEqual(DIRECT_FLOW_READY);
  const frames = Array.from({ length: 20 }, () => ({ v: 0, t: "device_direct", cmd: buildCommand({ list: f.list,
    from: f.phone, to: f.machine.device, id: `pty_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`,
    body: { op: "terminal_input", content: "sealed-load-marker" } }) }));
  for (const frame of frames) phone.send(frame);
  let admitted = 0;
  let refused = 0;
  for (const frame of frames) {
    const reply = JSON.parse(await phone.receive());
    expect(reply.id).toBe(frame.cmd.id);
    if (reply.t === "forwarded") {
      admitted++;
      const raw = await machine.receive();
      expect(raw).toBe(JSON.stringify(frame));
      expect(raw).not.toContain("sealed-load-marker");
    } else {
      refused++;
      expect(reply).toMatchObject({ v: 0, t: "error", code: "busy" });
      expect(reply.retryAfterMs).toBeWithin(100, 5001);
    }
  }
  expect(admitted).toBeGreaterThan(0);
  expect(refused).toBeGreaterThan(0);
});

test("a closing, paused TCP peer still occupies its account slot", async () => {
  const f = await fixture({ maxConnections: 3, accountConnections: 2 });
  const paused = new NodeWebSocket(`ws://127.0.0.1:${f.server.port}/ws`);
  cleanup.push(() => paused.terminate());
  const original = await peer(f, f.phone, undefined, f.phone, paused as unknown as WebSocket);
  await original.receive();
  paused.pause();
  const replacement = await peer(f, f.phone);
  expect(JSON.parse(await replacement.receive())).toEqual({ v: 0, t: "welcome" });
  expect(f.server.stats().sockets).toBe(2);
  const extra = await peer(f, f.machine);
  expect(JSON.parse(await extra.receive())).toMatchObject({ code: "rate_limited" });
  expect(await extra.reason).toBe("account connection limit");
  paused.resume();
  expect(await original.closed).toBe(4409);
  const deadline = performance.now() + 1000;
  while (f.server.stats().sockets > 1 && performance.now() < deadline) await Bun.sleep(1);
  expect(f.server.stats().sockets).toBe(1);
});

test("accounts and process have separate physical connection limits", async () => {
  const f = await fixture({ maxConnections: 2, accountConnections: 1 });
  const original = await peer(f, f.phone);
  expect(JSON.parse(await original.receive())).toEqual({ v: 0, t: "welcome" });
  const extra = await peer(f, f.phone);
  expect(JSON.parse(await extra.receive())).toMatchObject({ code: "rate_limited" });
  expect(await extra.closed).toBe(1013);
  expect(await extra.reason).toBe("account connection limit");
  expect(original.socket.readyState).toBe(WebSocket.OPEN);
  // The rejected socket leaves the process count asynchronously; wait for it before probing the process limit.
  for (let i = 0; i < 200 && f.server.stats().sockets !== 1; i++) await Bun.sleep(5);
  expect(f.server.stats().sockets).toBe(1);

  const pending = new WebSocket(`ws://127.0.0.1:${f.server.port}/ws`);
  cleanup.push(() => pending.close());
  await new Promise<void>((resolve, reject) => { pending.onopen = () => resolve(); pending.onerror = reject; });
  const response = await fetch(`http://127.0.0.1:${f.server.port}/ws`);
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("1");
  await f.server.stop();
  expect(await original.closed).toBe(1012);
  expect(await original.reason).toMatch(/^going_away:\d+$/);
  expect(f.server.stats()).toMatchObject({ sockets: 0, preAuth: 0, bufferedBytes: 0 });
});

test("forwards the exact sealed bytes and rejects plaintext fields and durable commands", async () => {
  const f = await fixture();
  const phone = await peer(f, f.phone);
  expect(JSON.parse(await phone.receive())).toEqual({ v: 0, t: "welcome" });
  const machine = await peer(f, f.machine);
  expect(JSON.parse(await machine.receive())).toEqual({ v: 0, t: "welcome" });
  expect(JSON.parse(await phone.receive())).toMatchObject({ t: "direct_presence", online: true });

  const marker = "plaintext-marker-in-the-terminal-body";
  const cmd = buildCommand({ list: f.list, from: f.phone, to: f.machine.device, id: `pty_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`,
    body: { op: "terminal_input", content: marker } });
  const frame = { v: 0, t: "device_direct", cmd };
  phone.send(frame);
  const raw = await machine.receive();
  expect(raw).toBe(JSON.stringify(frame));
  expect(raw).not.toContain(marker);
  phone.send({ ...frame, content: marker });
  expect(JSON.parse(await phone.receive())).toEqual({ v: 0, t: "error", code: "invalid" });
  phone.send({ ...cmd, id: "cmd_durable" });
  expect(JSON.parse(await phone.receive())).toEqual({ v: 0, t: "error", code: "unsupported_on_relay" });
  phone.send({ v: 0, t: "ping" });
  expect(JSON.parse(await phone.receive())).toEqual({ v: 0, t: "error", code: "unsupported_on_relay" });
});

test("route replacement fences the old socket and eviction keys only affect their routes", async () => {
  const f = await fixture();
  const phone = await peer(f, f.phone);
  await phone.receive();
  const old = await peer(f, f.machine);
  await old.receive();
  await phone.receive();
  const machine = await peer(f, f.machine, "two");
  await machine.receive();
  expect(await old.closed).toBe(4409);
  expect(JSON.parse(await phone.receive())).toMatchObject({ t: "direct_presence", device: f.machine.device, online: false });
  expect(JSON.parse(await phone.receive())).toMatchObject({ t: "direct_presence", device: f.machine.device, online: true });
  expect(f.server.replaceKeys(new Map([["two", f.published.get("two")!]]))).toBe(true);
  expect(await phone.closed).toBe(4401);
  expect(JSON.parse(await machine.receive())).toMatchObject({ t: "direct_presence", device: f.phone.device, online: false });
  expect(machine.socket.readyState).toBe(WebSocket.OPEN);
  f.advance(120_000);
  expect(await machine.closed).toBe(4401);
});

test("proof of possession is required, and refresh extends only the same live device", async () => {
  const f = await fixture();
  const fake = await peer(f, f.phone, "one", f.machine);
  expect(await fake.closed).toBe(4401);
  const phone = await peer(f, f.phone);
  await phone.receive();
  f.advance(60_000);
  phone.send({ v: 0, t: "relay_refresh", token: f.token(f.phone, "two") });
  expect(JSON.parse(await phone.receive())).toMatchObject({ t: "relay_refreshed" });
  f.server.replaceKeys(new Map([["two", f.published.get("two")!]]));
  expect(phone.socket.readyState).toBe(WebSocket.OPEN);
  phone.send({ v: 0, t: "relay_refresh", token: f.token(f.machine, "two") });
  expect(await phone.closed).toBe(4401);
});
