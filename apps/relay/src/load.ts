// Isolated load test. The harness creates its own relay and signs synthetic device traffic.
import { readdirSync } from "node:fs";
import { ed25519PublicKey, ed25519Sign, issueRelayAccessToken, relayTransportAuthDigest } from "@bosun/crypto";
import { addEntry, buildCommand, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, type DeviceIdentity } from "@bosun/identity";
import { b64u, DIRECT_FLOW_REQUEST, fromB64u } from "@bosun/protocol";
import { startLiveRelay } from "./server.ts";

const issuer = "https://account.load.invalid";
const origin = "ws://127.0.0.1";
const marker = "bosun-isolated-load-plaintext-marker";
type Metrics = ReturnType<Awaited<ReturnType<typeof startLiveRelay>>["stats"]> & { rss: number; fds: number };
type ChildMessage = { port: number } | { sample: Metrics } | { stopped: Metrics };
const BunSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

async function serve(publicKey: string) {
  const relay = await startLiveRelay({ issuer, origin, keys: new Map([["load", fromB64u(publicKey)]]), trustedIpHeader: "x-bosun-load-ip" });
  const sample = () => ({ ...relay.stats(), rss: process.memoryUsage.rss(),
    fds: readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length });
  process.send?.({ port: relay.port });
  process.on("message", message => {
    if (message === "sample") process.send?.({ sample: sample() });
    if (message === "stop") void relay.stop().then(() => {
      process.send?.({ stopped: sample() });
      process.disconnect?.();
    });
  });
  process.once("disconnect", () => { void relay.stop(); });
}

function numberArg(raw: string | undefined, fallback: number) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Expected positive integer load arguments");
  return value;
}

async function run() {
  const sockets = numberArg(process.argv[2], 10_000);
  const rate = numberArg(process.argv[3], 750);
  const seconds = numberArg(process.argv[4], 600);
  if (sockets % 2 !== 0 || sockets > 10_000 || rate > 900 || seconds > 3600) throw new Error("Load arguments exceed the isolated case bounds");
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const ready = Promise.withResolvers<number>();
  const stopped = Promise.withResolvers<Metrics>();
  let sample: Metrics | undefined;
  const child = Bun.spawn([process.execPath, import.meta.path, "--relay", b64u(ed25519PublicKey(seed))], {
    ipc(message: ChildMessage) {
      if ("port" in message) ready.resolve(message.port);
      else if ("sample" in message) sample = message.sample;
      else stopped.resolve(message.stopped);
    },
    stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  const startup = setTimeout(() => ready.reject(new Error("Isolated relay did not start")), 5000);
  const connections: WebSocket[] = [];
  const renew = new Set<{ at: number; send: () => void }>();
  let failure: Error | undefined;
  let goingAway = 0;
  let upgrading = false;
  let delivered = 0;
  let forwarded = 0;
  let sent = 0;
  let refused = 0;
  const latencies = new Uint32Array(2001);

  function connect(port: number, device: DeviceIdentity, account: string, index: number, onFrame: (raw: string) => void, onForward?: () => void) {
    const result = Promise.withResolvers<WebSocket>();
    const ws = new BunSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-bosun-load-ip": `10.20.${(index >> 8) & 255}.${index & 255}` } });
    connections.push(ws);
    const token = () => {
      const iat = Math.floor(Date.now() / 1000);
      return issueRelayAccessToken({ iss: issuer, aud: origin, account, device: device.device, role: device.role,
        pub: b64u(device.sign.publicKey), iat, exp: iat + 120 }, "load", seed);
    };
    const send = (value: unknown) => ws.send(JSON.stringify(value));
    const renewal = { at: performance.now() + 85_000 + index % 10_000, send: () => send({ v: 0, t: "relay_refresh", token: token() }) };
    const timer = setTimeout(() => result.reject(new Error("Synthetic peer did not negotiate")), 10_000);
    ws.onopen = () => send({ v: 0, t: "hello", mode: "device", account, device: device.device });
    ws.onerror = () => result.reject(new Error("Synthetic socket failed"));
    ws.onclose = ({ code, reason }) => {
      clearTimeout(timer);
      result.reject(new Error(`Synthetic peer closed during negotiation (${code})`));
      renew.delete(renewal);
      if (code === 1012 && /^going_away:(?:[2-9]\d{2}|[1-4]\d{3}|5000)$/.test(reason) && Number(reason.slice(11)) >= 250) goingAway++;
      else if (!upgrading) failure = new Error(`Synthetic socket closed with ${code}`);
    };
    ws.onmessage = ({ data }) => {
      const raw = String(data);
      if (raw.includes(marker)) failure = new Error("Application frame leaked the synthetic body marker");
      const message = JSON.parse(raw);
      if (message.t === "challenge") {
        if (message.relay !== origin) return result.reject(new Error("Unexpected synthetic relay challenge"));
        const sig = ed25519Sign(device.sign.seed, relayTransportAuthDigest({ relay: origin, account, device: device.device,
          nonce: message.nonce, at: message.at }));
        send({ v: 0, t: "auth", token: token(), sig: b64u(sig) });
      } else if (message.t === "welcome") send(DIRECT_FLOW_REQUEST);
      else if (message.t === "direct_flow_ready") {
        clearTimeout(timer);
        renew.add(renewal);
        result.resolve(ws);
      } else if (message.t === "device_direct") onFrame(raw);
      else if (message.t === "forwarded") { forwarded++; onForward?.(); }
      else if (message.t === "error" && message.code === "busy") refused++;
      else if (message.t === "error") failure = new Error(`Unexpected synthetic relay response: ${String(message.code)}`);
    };
    return result.promise;
  }

  type Pair = { send: () => void };
  const pairs: Pair[] = [];
  const renewal = setInterval(() => {
    const now = performance.now();
    for (const peer of renew) {
      if (peer.at > now) continue;
      peer.at = now + 90_000;
      peer.send();
    }
  }, 100);
  try {
    const port = await ready.promise;
    const connectPair = async (i: number) => {
      const { keys } = createAccount();
      const client = createDevice("client");
      const machine = createDevice("machine");
      const list = new DeviceList(keys.account);
      list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
      list.append(addEntry(list, deviceSigner(client), joinRequest(machine, keys.account), 2));
      const cmd = buildCommand({ list, from: client, to: machine.device, id: `pty_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`,
        body: { op: "terminal_input", text: marker } });
      const frame = JSON.stringify({ v: 0, t: "device_direct", cmd });
      let inFlight: number | undefined;
      let awaitingReceipt: number | undefined;
      await connect(port, machine, keys.account, i, raw => {
        if (raw !== frame || inFlight === undefined) { failure = new Error("Synthetic relay rewrote or duplicated a frame"); return; }
        inFlight = undefined;
        delivered++;
      });
      const sender = await connect(port, client, keys.account, i, () => { failure = new Error("Unexpected return frame"); }, () => {
        if (awaitingReceipt === undefined) { failure = new Error("Unexpected relay receipt"); return; }
        latencies[Math.min(latencies.length - 1, Math.floor(performance.now() - awaitingReceipt))]!++;
        awaitingReceipt = undefined;
      });
      pairs.push({ send() {
        if (inFlight !== undefined || awaitingReceipt !== undefined) return;
        inFlight = awaitingReceipt = performance.now();
        sender.send(frame);
        sent++;
      } });
    };
    // A batch uses at most 10 of the 32 pre-auth slots and paces handshake and negotiation traffic.
    for (let i = 0; i < sockets / 2; i += 10) {
      const start = performance.now();
      await Promise.all(Array.from({ length: Math.min(10, sockets / 2 - i) }, (_, offset) => connectPair(i + offset)));
      await Bun.sleep(Math.max(0, 170 - (performance.now() - start)));
      if (failure) throw failure;
    }
    const start = performance.now();
    let next = 0;
    for (let tick = 0; tick < seconds * 20; tick++) {
      const batch = Math.floor((tick + 1) * rate / 20) - Math.floor(tick * rate / 20);
      for (let i = 0; i < batch; i++) pairs[next++ % pairs.length]!.send();
      if (tick % 20 === 0) child.send("sample");
      if (failure) throw failure;
      await Bun.sleep(Math.max(0, start + (tick + 1) * 50 - performance.now()));
    }
    await Bun.sleep(100);
    if (failure) throw failure;
    if (sent !== rate * seconds || delivered !== sent || forwarded !== sent || refused || sample?.sockets !== sockets) {
      throw new Error(`Steady-state load failed: ${sent} sent, ${forwarded} admitted, ${delivered} delivered, ${refused} busy`);
    }
    let accumulated = 0;
    const p95Ms = latencies.findIndex(value => (accumulated += value) >= delivered * .95);
    upgrading = true;
    child.send("stop");
    const deadline = setTimeout(() => stopped.reject(new Error("Isolated relay did not drain")), 6500);
    const drained = await stopped.promise.finally(() => clearTimeout(deadline));
    await child.exited;
    await Bun.sleep(50);
    if (drained.bufferedBytes || drained.sockets || goingAway !== sockets) throw new Error("Graceful restart did not drain the isolated relay");
    console.log(JSON.stringify({ sockets, seconds, throughput: delivered / seconds, p95Ms,
      peakBufferedBytes: drained.peakBufferedBytes, relayRssBytes: sample.rss, relayFds: sample.fds, goingAway }));
  } finally {
    clearTimeout(startup);
    clearInterval(renewal);
    for (const ws of connections) ws.close();
    if (child.exitCode === null) child.kill();
  }
}

if (process.argv[2] === "--relay") await serve(process.argv[3]!);
else await run();
