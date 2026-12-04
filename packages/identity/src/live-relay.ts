import { relayTransportAuthDigest } from "@bosun/crypto";
import { b64u, DIRECT_FLOW_REQUEST, fromB64u, isRelayLoopback, MAX_DIRECT_BYTES } from "@bosun/protocol";
import { directReconnectDelay, DirectSendQueue, type DirectQueueBudget } from "./direct-send-queue.ts";
import { isDeviceId } from "./ids.ts";

export const RELAY_TRANSPORT_VERSION = 1;

type Message = { v: 0; t: string; [key: string]: unknown };
type DirectRelayOffer =
  | { kind: "legacy" }
  | { kind: "unavailable"; code: "relay_upgrade_required" | "relay_origin_mismatch" }
  | { kind: "split"; origin: string };

export function directRelayOffer(
  welcome: Record<string, unknown>,
  accountUrl: string, configured?: string, allowLoopback = false,
): DirectRelayOffer {
  if (welcome.relayTransport !== true) return { kind: "legacy" };
  if (welcome.minRelayTransportVersion !== RELAY_TRANSPORT_VERSION) {
    return { kind: "unavailable", code: "relay_upgrade_required" };
  }
  if (configured) {
    try {
      const url = new URL(configured);
      if ((url.protocol === "wss:" || (allowLoopback && url.protocol === "ws:" && isRelayLoopback(url.hostname))) &&
          !url.username && !url.password && !url.hash && !url.search &&
          (url.pathname === "/" || url.pathname === "/ws") && welcome.relayOrigin === url.origin &&
          new URL(accountUrl).host !== url.host) {
        return { kind: "split", origin: url.origin };
      }
    } catch { /* Reject a malformed origin without exposing it. */ }
  }
  return { kind: "unavailable", code: "relay_origin_mismatch" };
}

type Options = {
  origin: string;
  account: string;
  device: string;
  sign: (digest: Uint8Array) => string;
  requestToken: () => boolean;
  ready: () => boolean;
  onState: () => void;
  log?: (line: string) => void;
  onPeer: (device: string, online: boolean) => void;
  onMessage: (message: Message) => void;
  openSocket?: (url: string) => WebSocket;
  queueBudget?: DirectQueueBudget;
};

/** Only a recognized close reason is recorded. Server-supplied text may contain private data. */
export function relayCloseDiagnostic(code: number, reason: string): string {
  const cause = code === 1001 && reason === "heartbeat timeout" ? "heartbeat_timeout" : "unclassified";
  return `code=${code} cause=${cause}`;
}

const REQUEST_TIMEOUT_MS = 10_000;
const encoder = new TextEncoder();

function expiration(token: string): number | undefined {
  if (token.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return;
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromB64u(token.split(".")[1]!)));
    if (Number.isSafeInteger(body?.exp)) return body.exp * 1000;
  } catch { /* The token is opaque, aside from its renewal deadline. */ }
}

/** One live socket belongs to one already authenticated and drained account session. */
export class LiveRelayConnection {
  private socket: WebSocket | undefined;
  private welcomed = false;
  private requested = false;
  private stopped = false;
  private deadline?: ReturnType<typeof setTimeout>;
  private renewal?: ReturnType<typeof setTimeout>;
  private requestTimer?: ReturnType<typeof setTimeout>;
  private expiresAt = 0;
  private refreshAt = 0;
  private flow: "pending" | "legacy" | "active" = "pending";
  private retries = 0;
  private readonly outbound: DirectSendQueue;

  constructor(private readonly options: Options) {
    this.outbound = new DirectSendQueue({
      ready: () => this.connected,
      write: text => this.sendLegacy(text),
      onFailure: id => options.onMessage({ v: 0, t: "error", code: "direct_unavailable", id }),
      ...(options.queueBudget && { budget: options.queueBudget }),
    });
  }

  get connected(): boolean {
    return this.flow !== "pending" && this.authenticated();
  }

  private authenticated(): boolean {
    return this.welcomed && this.options.ready() && this.socket?.readyState === WebSocket.OPEN && Date.now() < this.expiresAt;
  }

  start(): void {
    this.fetchToken();
  }

  reset(): void {
    if (this.socket) this.failed(this.socket);
  }

  dropPeer(device: string): void {
    this.outbound.dropPeer(device);
  }

  cancel(ids: ReadonlySet<string>): void { this.outbound.cancel(ids); }

  stop(): void {
    this.stopSocket();
  }

  private stopSocket(closeDetail?: string): void {
    this.stopped = true;
    this.requested = false;
    clearTimeout(this.requestTimer);
    this.removeSocket(closeDetail);
  }

  send(text: string, expiresAt?: number, admitted?: () => void): boolean {
    if (!this.connected) return false;
    if (this.flow === "active") return this.outbound.send(text, expiresAt, admitted);
    const sent = this.sendLegacy(text);
    if (sent && admitted) queueMicrotask(admitted);
    return sent;
  }

  private sendLegacy(text: string): boolean {
    const socket = this.socket;
    if (!this.connected || !socket || text.length > MAX_DIRECT_BYTES) return false;
    const bytes = encoder.encode(text).length;
    if (bytes > MAX_DIRECT_BYTES || socket.bufferedAmount + bytes > 64 * 1024) return false;
    return this.write(socket, text);
  }

  receiveToken(message: Record<string, unknown>): void {
    if (!this.requested || this.stopped || !this.options.ready()) return;
    this.requested = false;
    clearTimeout(this.requestTimer);
    const token = message.token;
    const expiresAt = typeof token === "string" ? expiration(token) : undefined;
    if (typeof token !== "string" || expiresAt === undefined || expiresAt <= Date.now()) return this.retry();
    if (!this.socket) {
      this.open(token, expiresAt);
    } else if (this.authenticated() && expiresAt > this.expiresAt) {
      const socket = this.socket;
      this.refreshAt = expiresAt;
      if (!this.write(socket, JSON.stringify({ v: 0, t: "relay_refresh", token }))) return this.failed(socket);
      this.deadline = setTimeout(() => this.failed(socket), REQUEST_TIMEOUT_MS);
    } else {
      this.retry();
    }
  }

  private fetchToken(): void {
    if (this.stopped || this.requested || !this.options.ready()) return;
    clearTimeout(this.requestTimer);
    this.requested = true;
    if (!this.options.requestToken()) {
      this.requested = false;
      return this.retry();
    }
    this.requestTimer = setTimeout(() => {
      this.requested = false;
      this.retry();
    }, REQUEST_TIMEOUT_MS);
  }

  private retry(minimumMs = 0): void {
    if (this.stopped || this.requested) return;
    clearTimeout(this.requestTimer);
    this.requestTimer = setTimeout(() => this.fetchToken(), directReconnectDelay(this.retries++, minimumMs));
  }

  private write(socket: WebSocket, raw: string): boolean {
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return false;
    try { socket.send(raw); return true; }
    catch { return false; }
  }

  private open(initialToken: string, expiresAt: number): void {
    const { origin, account, device } = this.options;
    let socket: WebSocket;
    try {
      socket = (this.options.openSocket ?? ((url: string) => new WebSocket(url)))(origin + "/ws");
    } catch {
      this.retry();
      return;
    }
    this.socket = socket;
    this.expiresAt = expiresAt;
    this.deadline = setTimeout(() => this.failed(socket), REQUEST_TIMEOUT_MS);
    socket.onopen = () => {
      if (!this.write(socket, JSON.stringify({ v: 0, t: "hello", mode: "device", account, device }))) this.failed(socket);
    };
    let challenged = false;
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || this.stopped || !this.options.ready()) return;
      if (typeof data !== "string" || data.length > MAX_DIRECT_BYTES) return this.failed(socket);
      let message: Message;
      try { message = JSON.parse(data); } catch { return this.failed(socket); }
      if (message?.v !== 0 || typeof message.t !== "string") return this.failed(socket);
      if (!this.welcomed) {
        if (!challenged && message.t === "challenge") {
          const { nonce, at, relay } = message;
          if (relay !== origin || typeof nonce !== "string" || typeof at !== "number" || !Number.isSafeInteger(at) || at < 0 ||
              Object.keys(message).length !== 5) return this.failed(socket);
          try {
            const decoded = fromB64u(nonce);
            if (decoded.length !== 32 || b64u(decoded) !== nonce) return this.failed(socket);
            const sig = this.options.sign(relayTransportAuthDigest({ relay, account, device, nonce, at }));
            if (!this.write(socket, JSON.stringify({ v: 0, t: "auth", token: initialToken, sig }))) return this.failed(socket);
            challenged = true;
            initialToken = "";
          } catch { this.failed(socket); }
          return;
        }
        if (!challenged || message.t !== "welcome" || Object.keys(message).length !== 2) return this.failed(socket);
        this.welcomed = true;
        clearTimeout(this.deadline);
        this.deadline = setTimeout(() => this.failed(socket), REQUEST_TIMEOUT_MS);
        if (!this.write(socket, JSON.stringify(DIRECT_FLOW_REQUEST))) this.failed(socket);
        return;
      }
      if (!this.authenticated()) return this.failed(socket);
      if (this.flow === "pending" && (message.t === "direct_flow_ready" ||
          (message.t === "error" && message.code === "unsupported_on_relay"))) {
        if (message.t === "direct_flow_ready" && (message.version !== 1 || Object.keys(message).length !== 3)) return this.failed(socket);
        this.flow = message.t === "direct_flow_ready" ? "active" : "legacy";
        this.retries = 0;
        clearTimeout(this.deadline);
        this.scheduleRenewal();
        this.options.onState();
        return;
      }
      if (message.t === "relay_refreshed") {
        if (!this.refreshAt || message.exp !== this.refreshAt / 1000) return this.failed(socket);
        this.expiresAt = this.refreshAt;
        this.refreshAt = 0;
        clearTimeout(this.deadline);
        this.scheduleRenewal();
      } else if (message.t === "direct_presence") {
        if (typeof message.device === "string" && isDeviceId(message.device) && typeof message.online === "boolean") {
          if (!message.online) this.outbound.dropPeer(message.device);
          this.options.onPeer(message.device, message.online);
        }
      } else if (this.flow === "active" && this.outbound.receive(message)) {
        return;
      } else if (message.t === "device_direct" || message.t === "error") {
        this.options.onMessage(message);
      }
    };
    socket.onclose = ({ code, reason }) => {
      if (this.socket !== socket) return;
      initialToken = "";
      const detail = `source=socket ${relayCloseDiagnostic(code, reason)}`;
      if (code === 4409) this.stopSocket(detail);
      else {
        const delay = code === 1012 ? Number(/^going_away:(\d{3,4})$/.exec(reason)?.[1]) : 0;
        this.failed(socket, delay >= 250 && delay <= 5000 ? delay : 0, detail);
      }
    };
  }

  private scheduleRenewal(): void {
    clearTimeout(this.renewal);
    const delay = Math.max(5_000, Math.floor((this.expiresAt - Date.now()) / 2));
    this.renewal = setTimeout(() => this.fetchToken(), Math.min(delay, 60_000));
  }

  private removeSocket(closeDetail = "source=local"): void {
    const socket = this.socket;
    const wasOnline = this.flow !== "pending" && this.welcomed;
    this.socket = undefined;
    this.welcomed = false;
    this.flow = "pending";
    this.refreshAt = 0;
    this.expiresAt = 0;
    clearTimeout(this.deadline);
    clearTimeout(this.renewal);
    this.outbound.clear();
    socket?.close();
    if (wasOnline) {
      this.options.log?.(`live relay disconnected ${closeDetail}`);
      this.options.onState();
    }
  }

  private failed(socket: WebSocket, minimumMs = 0, closeDetail?: string): void {
    if (this.socket !== socket) return;
    this.removeSocket(closeDetail);
    this.retry(minimumMs);
  }
}
