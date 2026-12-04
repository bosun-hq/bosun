import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { isIP, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
// The alias avoids Bun 1.4.3's incomplete built-in replacement for npm ws.
import { WebSocket, WebSocketServer } from "ws-node";
import { decodeRelayAccessKey, ed25519Verify, machineDirectAuthDigest, verifyRelayAccessToken } from "@bosun/crypto";
import { type DirectQueueBudget, DirectSendQueue, isDeviceId, parseCommandEnvelope } from "@bosun/identity";
import { b64u, fromB64u, isDirectId, isTerminalEnvelopeId, MAX_DIRECT_BYTES, RateWindow } from "@bosun/protocol";
import type { IdentityProvider } from "./identity.ts";
import { type DirectAddress, isTailscaleIpv4, privateAddress, socketAddressMatches } from "./direct-network.ts";
import type { DirectCertificate } from "./direct-certificate.ts";
import type { RelayMessage } from "./relay-client.ts";

const SOCKET_LIMIT = 64;
const PENDING_LIMIT = 32;
const HELLO_MS = 5_000;
const AUTH_MS = 10_000;
const MAX_BYTES = 64 * 1024;
const CONTROL_BYTES = 512;

export type PrivateRoute = {
  device: string;
  send(text: string, expiresAt?: number): boolean;
  cancel(ids: ReadonlySet<string>): void;
  drop(): void;
};

type Claims = NonNullable<ReturnType<typeof verifyRelayAccessToken>>;
type Admission = { socket: Socket; remote: string; timer: ReturnType<typeof setTimeout>; pending: boolean; closeWs?: () => void };
type Credentials = { issuer: string; audience: string; keys: ReadonlyMap<string, Uint8Array> };
type Shared = {
  admissions: Set<Admission>;
  routes: Map<string, { route: PrivateRoute; claims: Claims; close(code: number, reason: string): void }>;
  challenges: RateWindow;
};

export function privateListenerState(): Shared { return { admissions: new Set(), routes: new Map(), challenges: new RateWindow(64, 1024) }; }

type ListenerOptions = {
  address: DirectAddress;
  certificate: DirectCertificate;
  state: Shared;
  identity: IdentityProvider;
  budget: DirectQueueBudget;
  ready(): Credentials | undefined;
  now(): number;
  onClose(route: PrivateRoute): void;
  onFailure(id: string): void;
  onFrame(raw: RelayMessage, route: PrivateRoute): Promise<void>;
  /** Loopback for isolated socket tests. Production always validates the bound interface. */
  fixtureAddress?: (address: string | undefined) => boolean;
};

export function relayVerificationKeys(raw: RelayMessage): ReadonlyMap<string, Uint8Array> | undefined {
  if (!isFrame(raw, "relay_keys", ["keys"]) || !Array.isArray(raw.keys) || raw.keys.length > 4) return;
  const keys = new Map<string, Uint8Array>();
  for (const entry of raw.keys) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).length !== 2 ||
        typeof entry.kid !== "string" || !/^[\u0021-\u007e]{1,128}$/.test(entry.kid) || keys.has(entry.kid) ||
        typeof entry.pub !== "string") return;
    try { keys.set(entry.kid, decodeRelayAccessKey(entry.pub)); } catch { return; }
  }
  return keys;
}

function isFrame(raw: RelayMessage, type: string, fields: readonly string[]): boolean {
  return raw.v === 0 && raw.t === type && Object.keys(raw).length === fields.length + 2 && fields.every(key => Object.hasOwn(raw, key));
}

function remoteKey(socket: Socket): string {
  return `${socket.remoteAddress}/${socket.remotePort}`;
}

function verifyClient(opts: ListenerOptions, device: string, token: unknown): Claims | undefined {
  const ready = opts.ready();
  if (!ready) return;
  const claims = verifyRelayAccessToken(token, { ...ready, now: Math.floor(opts.now() / 1000) });
  const { identity } = opts;
  const enrolled = identity.list.get(device);
  if (!claims || claims.account !== identity.account || claims.device !== device || claims.role !== "client" ||
      identity.list.frozen || !identity.list.isActive(device) || enrolled?.role !== "client" ||
      b64u(enrolled.sign) !== claims.pub) return;
  return claims;
}

export async function startPrivateListener(opts: ListenerOptions): Promise<{ origin: string; close(): void; rotate(cert: DirectCertificate): void }> {
  const { address, certificate, state } = opts;
  const raw = new Map<string, Admission>();
  const http = createHttpServer({ headersTimeout: HELLO_MS, requestTimeout: HELLO_MS, maxHeaderSize: 4096 }, (_request, response) => {
    response.writeHead(404, { Connection: "close" }).end();
  });
  // Bun's HTTPS facade emits connection only after TLS. The TLS server owns
  // TCP admission, then passes only completed handshakes to the HTTP parser.
  const tls = createTlsServer({ key: certificate.key, cert: certificate.cert, minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
    handshakeTimeout: HELLO_MS }, socket => {
    if (!raw.has(remoteKey(socket)) || !opts.ready() || !validAddress(socket.localAddress) || !validPeer(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    http.emit("connection", socket);
  });
  const server = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: MAX_DIRECT_BYTES,
    perMessageDeflate: false, closeTimeout: 1_000 } as ConstructorParameters<typeof WebSocketServer>[0]);
  const validAddress = (local: string | undefined): boolean => opts.fixtureAddress
    ? opts.fixtureAddress(local) : socketAddressMatches(local, address);
  const validPeer = (peer: string | undefined): boolean => {
    if (opts.fixtureAddress) return opts.fixtureAddress(peer);
    const canonical = privateAddress((peer ?? "").split("%")[0]!);
    return !!canonical && (!isTailscaleIpv4(canonical) || isTailscaleIpv4(address.address));
  };
  let origin = "";
  tls.on("connection", socket => {
    if (!opts.ready() || !validAddress(socket.localAddress) || !validPeer(socket.remoteAddress) ||
        state.admissions.size >= SOCKET_LIMIT || [...state.admissions].filter(entry => entry.pending).length >= PENDING_LIMIT) {
      socket.destroy();
      return;
    }
    const endpoint = remoteKey(socket);
    const admission: Admission = { socket, remote: socket.remoteAddress!, pending: true,
      timer: setTimeout(() => socket.destroy(), HELLO_MS) };
    raw.set(endpoint, admission);
    state.admissions.add(admission);
    socket.once("close", () => {
      clearTimeout(admission.timer);
      if (raw.get(endpoint) === admission) raw.delete(endpoint);
      state.admissions.delete(admission);
    });
  });
  tls.on("tlsClientError", (_error, socket) => { socket.destroy(); });
  http.on("upgrade", (request, socket, head) => {
    const accepted = request.socket;
    const admission = raw.get(remoteKey(accepted));
    if (!admission || !admission.pending || request.url !== "/ws" || !opts.ready() ||
        !validAddress(accepted.localAddress) || !validPeer(accepted.remoteAddress)) {
      socket.destroy();
      return;
    }
    server.handleUpgrade(request, socket, head, ws => {
      clearTimeout(admission.timer);
      observeConnection(opts, ws, admission, origin);
    });
  });
  await new Promise<void>((resolve, reject) => {
    tls.once("error", reject);
    tls.listen({ host: address.host, port: 0, ipv6Only: isIP(address.address) === 6 }, () => {
      tls.off("error", reject);
      resolve();
    });
  });
  tls.on("error", () => {
    for (const admission of raw.values()) admission.socket.destroy();
  });
  const bound = tls.address();
  if (!bound || typeof bound === "string") { tls.close(); throw new Error("private listener lacks a bound port"); }
  const host = isIP(address.address) === 6 ? `[${address.address}]` : address.address;
  origin = new URL(`wss://${host}:${bound.port}`).origin;
  return {
    origin,
    close() {
      tls.close();
      for (const admission of raw.values()) {
        if (admission.closeWs) admission.closeWs();
        else admission.socket.destroy();
      }
      server.close();
    },
    rotate(next) { tls.setSecureContext({ cert: next.cert, key: next.key, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" }); },
  };
}

function observeConnection(opts: ListenerOptions, ws: WebSocket, admission: Admission, origin: string): void {
  const { identity, now, state } = opts;
  const connected = now();
  let hello: { device: string; nonce: string; at: number } | undefined;
  let current: { route: PrivateRoute; claims: Claims; close(code: number, reason: string): void } | undefined;
  let closing = false;
  let negotiated = false;
  let timer = setTimeout(() => close(1008, "hello timeout"), HELLO_MS);
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const incoming: { raw: RelayMessage; bytes: number }[] = [];
  let incomingBytes = 0;
  let dispatching = false;

  const write = (text: string, control = false): boolean => {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + Buffer.byteLength(text) > MAX_BYTES - (control ? 0 : CONTROL_BYTES)) return false;
    try { ws.send(text); return true; } catch { return false; }
  };
  const reply = (raw: RelayMessage) => write(JSON.stringify({ v: 0, ...raw }), true);
  const active = (): boolean => {
    if (!current || state.routes.get(current.route.device) !== current) return false;
    const { claims } = current;
    const key = opts.ready()?.keys.get(claims.kid);
    return ws.readyState === WebSocket.OPEN && now() < claims.exp * 1000 && !!key &&
      !identity.list.frozen && identity.list.isActive(claims.device) && identity.list.get(claims.device)?.role === "client";
  };
  const outbound = new DirectSendQueue({ write, ready: active, onFailure: opts.onFailure, budget: opts.budget });
  const clear = () => {
    clearTimeout(timer);
    clearTimeout(expiry);
    outbound.clear();
    if (current && state.routes.get(current.route.device) === current) {
      state.routes.delete(current.route.device);
      opts.onClose(current.route);
    }
    incoming.length = 0;
    incomingBytes = 0;
  };
  function close(code: number, reason: string): void {
    if (closing) return;
    closing = true;
    clear();
    ws.close(code, reason);
  }
  admission.closeWs = () => close(1001, "going away");
  const refreshExpiry = () => {
    clearTimeout(expiry);
    expiry = setTimeout(() => close(4401, "expired"), Math.max(0, current!.claims.exp * 1000 - now()));
    expiry.unref();
  };
  const dispatch = async () => {
    if (dispatching) return;
    dispatching = true;
    try {
      while (incoming.length && active()) {
        const frame = incoming[0]!;
        try { await opts.onFrame(frame.raw, current!.route); } catch { close(1011, "dispatch failed"); }
        if (incoming[0] === frame) {
          incoming.shift();
          incomingBytes -= frame.bytes;
        }
      }
    } finally { dispatching = false; }
  };
  ws.on("error", () => clear());
  ws.on("close", clear);
  ws.on("message", (buffer, binary) => {
    if (closing) return;
    if (binary || !(buffer instanceof Buffer)) { close(1003, "text required"); return; }
    let message: RelayMessage;
    try {
      const value: unknown = JSON.parse(buffer.toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      message = value as RelayMessage;
    } catch { close(1003, "invalid JSON"); return; }
    if (!current) {
      if (!hello) {
        if (!isFrame(message, "hello", ["mode", "account", "device", "machine"]) || message.mode !== "device" ||
            message.account !== identity.account || message.machine !== identity.machine.device || !isDeviceId(message.device) ||
            !opts.ready() || now() - connected >= HELLO_MS) { close(4401, "unauthorized"); return; }
        if (!state.challenges.take(admission.remote, performance.now())) {
          reply({ t: "error", code: "rate_limited" });
          close(1013, "challenge rate limit");
          return;
        }
        hello = { device: message.device, at: now(), nonce: b64u(randomBytes(32)) };
        clearTimeout(timer);
        timer = setTimeout(() => close(4401, "handshake timeout"), Math.max(0, AUTH_MS - (now() - connected)));
        if (!reply({ t: "challenge", machine: identity.machine.device, origin, nonce: hello.nonce, at: hello.at })) close(1013, "backpressure");
        return;
      }
      if (!isFrame(message, "auth", ["token", "sig"]) || typeof message.sig !== "string" ||
          now() - connected >= AUTH_MS || Math.abs(now() - hello.at) > 5_000) { close(4401, "unauthorized"); return; }
      const claims = verifyClient(opts, hello.device, message.token);
      let signature: Uint8Array;
      try { signature = fromB64u(message.sig); } catch { close(4401, "unauthorized"); return; }
      if (!claims || signature.length !== 64 || b64u(signature) !== message.sig ||
          !ed25519Verify(claims.publicKey, machineDirectAuthDigest({ account: identity.account, device: hello.device,
            machine: identity.machine.device, origin, nonce: hello.nonce, at: hello.at }), signature)) {
        close(4401, "unauthorized"); return;
      }
      const route: PrivateRoute = {
        device: hello.device,
        send: (text, expiresAt) => negotiated && outbound.send(text, expiresAt),
        cancel: ids => outbound.cancel(ids),
        drop: () => close(4409, "replaced"),
      };
      const previous = state.routes.get(hello.device);
      previous?.close(4409, "replaced");
      current = { route, claims, close };
      state.routes.set(hello.device, current);
      clearTimeout(timer);
      admission.pending = false;
      refreshExpiry();
      if (!reply({ t: "welcome" })) close(1013, "backpressure");
      return;
    }
    if (!active()) { close(4401, "unauthorized"); return; }
    if (isFrame(message, "relay_refresh", ["token"])) {
      const claims = verifyClient(opts, current.route.device, message.token);
      if (!claims || claims.exp <= current.claims.exp || claims.pub !== current.claims.pub) { close(4401, "unauthorized"); return; }
      current.claims = claims;
      refreshExpiry();
      if (!reply({ t: "relay_refreshed", exp: claims.exp })) close(1013, "backpressure");
      return;
    }
    if (isFrame(message, "direct_flow", ["version"]) && message.version === 1) {
      negotiated = true;
      if (!reply({ t: "direct_flow_ready", version: 1 })) close(1013, "backpressure");
      return;
    }
    if (negotiated && outbound.receive(message)) return;
    let cmd: ReturnType<typeof parseCommandEnvelope>;
    try {
      if (!negotiated || !isFrame(message, "device_direct", ["cmd"])) throw new Error();
      cmd = parseCommandEnvelope(message.cmd);
      if (cmd.from !== current.route.device || cmd.to !== identity.machine.device ||
          (!isDirectId(cmd.id) && !isTerminalEnvelopeId(cmd.id))) throw new Error();
    } catch { close(1008, "invalid frame"); return; }
    const bytes = buffer.byteLength;
    if (incoming.length >= 32 || incomingBytes + bytes > MAX_BYTES) {
      if (!reply({ t: "error", code: "busy", id: cmd.id, retryAfterMs: 100 })) close(1013, "backpressure");
      return;
    }
    incoming.push({ raw: message, bytes });
    incomingBytes += bytes;
    if (!reply({ t: "forwarded", id: cmd.id })) { close(1013, "backpressure"); return; }
    void dispatch();
  });
}
