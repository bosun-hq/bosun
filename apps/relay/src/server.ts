import { ed25519Verify, relayTransportAuthDigest, verifyRelayAccessToken } from "@bosun/crypto";
import { isAccountId, isDeviceId, parseCommandEnvelope } from "@bosun/identity";
import { b64u, DIRECT_FLOW_READY, fromB64u, isDirectId, isRelayLoopback, isTerminalEnvelopeId, MAX_DIRECT_BYTES, MessageBudget, RateWindow } from "@bosun/protocol";
import { createServer } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
// Bun's WebSocket close callback runs before TCP teardown. Use the underlying socket for admission accounting.
import { WebSocket, WebSocketServer } from "ws-node";
import { relayLimits, type RelayLimits } from "./limits.ts";

type Credential = NonNullable<ReturnType<typeof verifyRelayAccessToken>>;
type Challenge = { account: string; device: string; relay: string; nonce: string; at: number };
type Connection = {
  ip: string;
  opened: number;
  closing: boolean;
  flow: boolean;
  queued: number;
  reserved: number;
  refusal?: { until: number; count: number };
  account?: AccountState;
  challenge?: Challenge;
  credential?: Credential;
  lastInbound: number;
  pongBy?: number;
  buffered?: { bytes: number; until: number };
};
type Socket = { ws: WebSocket; data: Connection };
type AccountState = { sockets: number; bytes: number; routes: Map<string, Socket> };
type Keys = ReadonlyMap<string, Uint8Array>;
type Options = {
  issuer: string;
  origin: string;
  keys: Keys;
  port?: number;
  hostname?: string;
  trustedIpHeader?: string;
  now?: () => number;
  limits?: Partial<RelayLimits>;
};

const MAX_PRE_AUTH = 32;
const incoming = new Set(["hello", "auth", "relay_refresh", "device_direct", "direct_flow"]);
const websocketHeaderBytes = 10;
const burstLimit = (perSecond: number) => ({ perSecond, burst: perSecond * 2 });

export async function startLiveRelay(options: Options) {
  const validOrigin = (text: string, secure: string, insecure: string) => {
    const url = URL.parse(text);
    return url?.origin === text && (url.protocol === secure || (url.protocol === insecure && isRelayLoopback(url.hostname)));
  };
  if (!validOrigin(options.issuer, "https:", "http:") || !validOrigin(options.origin, "wss:", "ws:") ||
      options.issuer.replace(/^http/, "ws") === options.origin) throw new Error("Invalid account or live relay origin");
  const loopback = options.origin.startsWith("ws:");
  const hostname = options.hostname ?? (loopback ? "127.0.0.1" : "0.0.0.0");
  if (loopback && !isRelayLoopback(hostname)) throw new Error("Loopback WS requires a loopback listener");
  const now = options.now ?? Date.now;
  const limits = relayLimits(options.limits);
  let keys = options.keys;
  const retired = new Set<string>();
  const connections = new Set<Socket>();
  const accounts = new Map<string, AccountState>();
  const challenges = new RateWindow(64, Math.max(limits.maxConnections, 4096));
  const budget = new MessageBudget(burstLimit(limits.messagesPerSecond), burstLimit(limits.accountMessagesPerSecond),
    limits.maxConnections, burstLimit(limits.accountBytesPerSecond));
  let socketCount = 0;
  let preAuthCount = 0;
  let totalBytes = 0;
  let peakBytes = 0;
  let accepting = true;
  let stopping: Promise<void> | undefined;

  function charge(state: Connection, delta: number) {
    totalBytes += delta;
    peakBytes = Math.max(peakBytes, totalBytes);
    if (state.account) state.account.bytes += delta;
  }

  function sync(ws: Socket) {
    if (!connections.has(ws)) return;
    const queued = ws.ws.bufferedAmount;
    charge(ws.data, queued - ws.data.queued);
    ws.data.queued = queued;
  }

  function reserve(ws: Socket, bytes: number, control: boolean): boolean {
    const state = ws.data;
    if (state.closing || ws.ws.readyState !== WebSocket.OPEN) return false;
    sync(ws);
    const socketCap = limits.socketBufferBytes - (control ? 0 : limits.socketControlBytes);
    const processCap = limits.totalBufferBytes - (control ? 0 : limits.totalControlBytes);
    const accountCap = limits.accountBufferBytes - (control ? 0 : limits.accountControlBytes);
    if (state.queued + state.reserved + bytes > socketCap || totalBytes + bytes > processCap ||
        (state.account && state.account.bytes + bytes > accountCap)) return false;
    state.reserved += bytes;
    charge(state, bytes);
    return true;
  }

  function release(ws: Socket, bytes: number) {
    if (!connections.has(ws)) return;
    ws.data.reserved -= bytes;
    charge(ws.data, -bytes);
  }

  function write(ws: Socket, raw: string, bytes: number): boolean {
    try {
      if (ws.ws.readyState !== WebSocket.OPEN) return false;
      ws.ws.send(raw);
      return true;
    }
    catch { return false; }
    finally {
      if (connections.has(ws)) {
        release(ws, bytes);
        sync(ws);
      }
    }
  }

  function send(ws: Socket, value: unknown) {
    if (ws.data.closing) return;
    const raw = JSON.stringify(value);
    const bytes = Buffer.byteLength(raw) + websocketHeaderBytes;
    if (!reserve(ws, bytes, true) || !write(ws, raw, bytes)) close(ws, 1013, "backpressure");
  }

  const error = (ws: Socket, code: string, id?: string) => send(ws, { v: 0, t: "error", code, ...(id !== undefined && { id }) });

  function busy(ws: Socket, id: string) {
    if (!ws.data.flow) return error(ws, "direct_unavailable", id);
    send(ws, { v: 0, t: "error", code: "busy", id, retryAfterMs: 250 + Math.floor(Math.random() * 251) });
  }

  function announce(credential: Credential, online: boolean) {
    const peers = accounts.get(credential.account)?.routes;
    if (!peers) return;
    for (const peer of [...peers.values()]) {
      const target = peer.data.credential!;
      if (target.role !== credential.role && valid(peer)) {
        send(peer, { v: 0, t: "direct_presence", device: credential.device, online });
      }
    }
  }

  function detach(ws: Socket): Credential | undefined {
    const current = ws.data.credential;
    if (!current) return;
    const routes = ws.data.account!.routes;
    if (routes.get(current.device) !== ws) return;
    routes.delete(current.device);
    return current;
  }

  function remove(ws: Socket) {
    if (!connections.delete(ws)) return;
    const state = ws.data;
    const detached = detach(ws);
    socketCount--;
    charge(state, -(state.queued + state.reserved));
    if (state.account) {
      state.account.sockets--;
      if (!state.account.sockets) accounts.delete(state.credential!.account);
    } else {
      preAuthCount--;
    }
    if (detached) announce(detached, false);
  }

  function close(ws: Socket, code: number, reason: string) {
    if (ws.data.closing) return;
    const bytes = Buffer.byteLength(reason) + 2 + websocketHeaderBytes;
    const room = reserve(ws, bytes, true);
    ws.data.closing = true;
    const detached = detach(ws);
    if (room) {
      ws.ws.close(code, reason);
      release(ws, bytes);
      sync(ws);
    } else ws.ws.terminate();
    if (detached && code !== 1012) announce(detached, false);
  }

  function valid(ws: Socket): boolean {
    if (ws.data.closing || ws.ws.readyState !== WebSocket.OPEN) return false;
    const current = ws.data.credential;
    return current !== undefined && current.exp * 1000 > now() && keys.has(current.kid) &&
      ws.data.account?.routes.get(current.device) === ws;
  }

  function verify(token: unknown) {
    return verifyRelayAccessToken(token, { issuer: options.issuer, audience: options.origin, keys, now: Math.floor(now() / 1000) });
  }

  function authenticate(ws: Socket, message: Record<string, unknown>) {
    const challenge = ws.data.challenge!;
    delete ws.data.challenge;
    const credential = verify(message.token);
    let signature: Uint8Array;
    try {
      if (typeof message.sig !== "string" || message.sig.length !== 86) return close(ws, 4401, "unauthorized");
      signature = fromB64u(message.sig);
    } catch { return close(ws, 4401, "unauthorized"); }
    if (!credential || credential.account !== challenge.account ||
        credential.device !== challenge.device || !ed25519Verify(credential.publicKey, relayTransportAuthDigest(challenge), signature)) {
      return close(ws, 4401, "unauthorized");
    }
    const account = accounts.get(credential.account) ?? { sockets: 0, bytes: 0, routes: new Map<string, Socket>() };
    sync(ws);
    if (account.sockets >= limits.accountConnections || account.bytes + ws.data.queued > limits.accountBufferBytes) {
      error(ws, "rate_limited");
      return close(ws, 1013, "account connection limit");
    }
    accounts.set(credential.account, account);
    account.sockets++;
    account.bytes += ws.data.queued;
    preAuthCount--;
    ws.data.account = account;
    const prior = account.routes.get(credential.device);
    if (prior) close(prior, 4409, "replaced");
    ws.data.credential = credential;
    account.routes.set(credential.device, ws);
    send(ws, { v: 0, t: "welcome" });
    if (valid(ws)) announce(credential, true);
  }

  function forward(ws: Socket, raw: string, bytes: number, inner: unknown, permitted: boolean) {
    let command;
    try { command = parseCommandEnvelope(inner); } catch { return error(ws, "invalid"); }
    if (!isDirectId(command.id) && !isTerminalEnvelopeId(command.id)) return error(ws, "invalid");
    const sender = ws.data.credential!;
    if (command.from !== sender.device) return error(ws, "from_mismatch", command.id);
    const target = ws.data.account!.routes.get(command.to);
    if (!target || !valid(target) || target.data.credential!.role === sender.role) return error(ws, "direct_unavailable", command.id);
    if (!permitted || !accepting) return busy(ws, command.id);
    const targetBytes = bytes + websocketHeaderBytes;
    if (!reserve(target, targetBytes, false)) return busy(ws, command.id);
    const receipt = ws.data.flow ? JSON.stringify({ v: 0, t: "forwarded", id: command.id }) : "";
    const receiptBytes = receipt ? Buffer.byteLength(receipt) + websocketHeaderBytes : 0;
    if (receipt && !reserve(ws, receiptBytes, true)) {
      release(target, targetBytes);
      return close(ws, 1013, "backpressure");
    }
    if (!write(target, raw, targetBytes)) {
      if (receipt) release(ws, receiptBytes);
      close(target, 1013, "backpressure");
      return error(ws, "direct_unavailable", command.id);
    }
    if (receipt && !write(ws, receipt, receiptBytes)) close(ws, 1013, "backpressure");
  }

  function handle(ws: Socket, raw: string, at: number) {
    const current = ws.data.credential;
    if (current && !valid(ws)) return close(ws, 4401, "expired credential");
    if (!current && at >= ws.data.opened + (ws.data.challenge ? 10_000 : 5000)) {
      return ws.data.challenge ? close(ws, 4401, "handshake timeout") : close(ws, 1008, "hello timeout");
    }
    const bytes = Buffer.byteLength(raw);
    const permitted = budget.take(current?.account, at, bytes);
    if (!permitted) {
      const session = ws.data;
      if (!session.refusal || session.refusal.until <= at) session.refusal = { until: at + 1000, count: 0 };
      if (!current || ++session.refusal.count > 32) return close(ws, 1013, "message rate limit");
    }
    let message: Record<string, unknown>;
    const invalid = () => permitted ? error(ws, "invalid") : close(ws, 1013, "message rate limit");
    try { message = JSON.parse(raw); } catch { return invalid(); }
    if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.t !== "string") return invalid();
    if (!incoming.has(message.t)) return permitted ? error(ws, "unsupported_on_relay") : close(ws, 1013, "message rate limit");
    try {
      if (message.v !== 0 || JSON.stringify(message) !== raw) return invalid();
    } catch { return invalid(); }
    const fields = Object.keys(message).length;
    if (message.t === "device_direct" && current && fields === 3) return forward(ws, raw, bytes, message.cmd, permitted);
    if (!permitted) {
      error(ws, "rate_limited");
      return close(ws, 1013, "message rate limit");
    }
    if (message.t === "hello" && !current && !ws.data.challenge) {
      if (fields !== 5 || message.mode !== "device" || !isAccountId(message.account) || !isDeviceId(message.device)) return error(ws, "invalid");
      if (!challenges.take(ws.data.ip, at)) {
        error(ws, "rate_limited");
        return close(ws, 1013, "challenge rate limit");
      }
      const { account, device } = message;
      const { origin: relay } = options;
      const nonce = b64u(crypto.getRandomValues(new Uint8Array(32)));
      const issued = now();
      ws.data.challenge = { account, device, relay, nonce, at: issued };
      return send(ws, { v: 0, t: "challenge", relay, nonce, at: issued });
    }
    if (message.t === "auth" && ws.data.challenge) {
      if (fields !== 4) return close(ws, 4401, "unauthorized");
      return authenticate(ws, message);
    }
    if (message.t === "relay_refresh" && current) {
      const next = fields === 3 ? verify(message.token) : null;
      if (!next || next.account !== current.account || next.device !== current.device || next.pub !== current.pub ||
          next.role !== current.role || next.exp <= current.exp) return close(ws, 4401, "invalid refresh");
      ws.data.credential = next;
      return send(ws, { v: 0, t: "relay_refreshed", exp: next.exp });
    }
    if (message.t === "direct_flow" && current && fields === 3 && message.version === 1) {
      ws.data.flow = true;
      return send(ws, DIRECT_FLOW_READY);
    }
    return error(ws, "invalid");
  }

  const full = () => !accepting || socketCount >= limits.maxConnections || preAuthCount >= MAX_PRE_AUTH;
  const retryAfter = () => accepting ? "1" : "5";
  const rateLimited = JSON.stringify({ v: 0, t: "error", code: "rate_limited" });
  const path = (url: string | undefined) => url?.split("?", 1)[0];
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, (request, response) => {
    const headers = { Connection: "close" };
    if (request.method === "GET" && path(request.url) === "/health") {
      response.writeHead(accepting ? 200 : 503, headers).end(accepting ? "ok" : "unavailable");
    } else if (request.method === "GET" && path(request.url) === "/ws") {
      if (full()) response.writeHead(503, { ...headers, "Retry-After": retryAfter(), "Content-Type": "application/json" }).end(rateLimited);
      else response.writeHead(400, headers).end("upgrade failed");
    } else response.writeHead(404, headers).end();
  });
  const websocket = new WebSocketServer({
    noServer: true, clientTracking: false, maxPayload: MAX_DIRECT_BYTES, perMessageDeflate: false, autoPong: false, closeTimeout: 1000,
  } as ConstructorParameters<typeof WebSocketServer>[0]);
  const transports = new Set<Duplex>();
  server.on("upgrade", (request, transport, head) => {
    if (request.method !== "GET" || path(request.url) !== "/ws") {
      transport.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    if (full()) {
      transport.end(`HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: ${retryAfter()}\r\nContent-Type: application/json\r\nContent-Length: ${rateLimited.length}\r\n\r\n${rateLimited}`);
      return;
    }
    socketCount++;
    preAuthCount++;
    transports.add(transport);
    let upgraded: Socket | undefined;
    transport.once("close", () => {
      transports.delete(transport);
      if (upgraded) remove(upgraded);
      else { socketCount--; preAuthCount--; }
    });
    transport.on("error", () => transport.destroy());
    const candidate = options.trustedIpHeader && request.headers[options.trustedIpHeader.toLowerCase()];
    const ip = typeof candidate === "string" && isIP(candidate) ? candidate : request.socket.remoteAddress ?? "";
    websocket.handleUpgrade(request, transport, head, ws => {
      const at = performance.now();
      const socket: Socket = { ws, data: { ip, opened: at, lastInbound: at, closing: false, flow: false, queued: 0, reserved: 0 } };
      upgraded = socket;
      connections.add(socket);
      ws.on("message", (message, binary) => {
        if (socket.data.closing) return;
        if (binary || !Buffer.isBuffer(message)) return close(socket, 1003, "text required");
        activity(socket);
        handle(socket, message.toString("utf8"), socket.data.lastInbound);
      });
      ws.on("ping", payload => {
        activity(socket);
        socketControl(socket, payload.length, () => ws.pong(payload));
      });
      ws.on("pong", () => activity(socket));
      ws.on("error", () => transport.destroy());
      transport.on("drain", () => sync(socket));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: options.port ?? 0, host: hostname }, () => {
      server.off("error", reject);
      resolve();
    });
  });

  function socketControl(ws: Socket, length: number, sendControl: () => void): boolean {
    const bytes = length + websocketHeaderBytes;
    if (!reserve(ws, bytes, true)) { close(ws, 1013, "backpressure"); return false; }
    try { sendControl(); return true; }
    catch { close(ws, 1013, "backpressure"); return false; }
    finally { release(ws, bytes); sync(ws); }
  }

  function activity(ws: Socket) {
    ws.data.lastInbound = performance.now();
    delete ws.data.pongBy;
  }

  const timer = setInterval(() => {
    const at = performance.now();
    budget.prune(at);
    for (const ws of connections) {
      const state = ws.data;
      sync(ws);
      if (state.closing) continue;
      if (!state.credential) {
        if (state.challenge && at >= state.opened + 10_000) close(ws, 4401, "handshake timeout");
        else if (!state.challenge && at >= state.opened + 5000) close(ws, 1008, "hello timeout");
        continue;
      }
      if (!valid(ws)) { close(ws, 4401, "expired credential"); continue; }
      const pending = state.queued;
      if (pending > 0) {
        if (!state.buffered || pending < state.buffered.bytes) state.buffered = { bytes: pending, until: at + 10_000 };
        else if (at >= state.buffered.until) close(ws, 1001, "heartbeat timeout");
        delete state.pongBy;
      } else if (state.buffered) {
        delete state.buffered;
        activity(ws);
      } else if (state.pongBy !== undefined) {
        if (at >= state.pongBy) close(ws, 1001, "heartbeat timeout");
      } else if (at >= state.lastInbound + 20_000) {
        if (socketControl(ws, 0, () => ws.ws.ping())) state.pongBy = at + 10_000;
      }
    }
  }, 250);
  timer.unref();

  async function drain() {
    accepting = false;
    const deadline = performance.now() + 5000;
    while (totalBytes > 0 && performance.now() < deadline) await Bun.sleep(20);
    clearInterval(timer);
    for (const ws of connections) close(ws, 1012, `going_away:${250 + Math.floor(Math.random() * 4751)}`);
    // Peers which stopped reading cannot prolong shutdown while waiting for a close handshake.
    const force = setTimeout(() => { for (const socket of transports) socket.destroy(); }, 1000);
    try {
      await new Promise<void>(resolve => server.close(() => resolve()));
      while (transports.size) await Bun.sleep(10);
    }
    finally { clearTimeout(force); }
  }

  return {
    port: (server.address() as { port: number }).port,
    stats: () => ({ sockets: socketCount, preAuth: preAuthCount, bufferedBytes: totalBytes, peakBufferedBytes: peakBytes }),
    replaceKeys(updated: Keys) {
      for (const [kid, value] of updated) {
        const prior = keys.get(kid);
        if (retired.has(kid) || (prior && !prior.every((byte, index) => byte === value[index]))) return false;
      }
      for (const kid of keys.keys()) if (!updated.has(kid)) retired.add(kid);
      keys = updated;
      for (const socket of connections) {
        if (socket.data.credential && !keys.has(socket.data.credential.kid)) close(socket, 4401, "retired key");
      }
      return true;
    },
    stop: () => stopping ??= drain(),
  };
}
