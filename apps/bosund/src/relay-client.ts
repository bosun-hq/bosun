// Outbound relay connection (bosund never listens on a public port, plan §7.2).
//
// Connects with a device signature (§11.10), or a shared token on an explicitly enabled development relay. Reconnects
// with jittered exponential backoff, and tells the owner about every session (`onSession`, after
// `welcome`) and every message. Close codes (relay `server.ts`, protocol §7):
// - 1012 service restart: reconnect soon, without growing the backoff;
// - 1013 try again later (the relay could not deliver a required message): reconnect with backoff, then
//   resume from our own cursors; unacked commands are redelivered;
// - 4401 and 4403: retry slowly after authentication or admission fails.
// The URL and token are never logged.

import { ed25519Sign } from "@bosun/crypto";
import { hasThreadDeleteWelcome } from "@bosun/identity";
import { directRelayOffer, LiveRelayConnection, relayCloseDiagnostic, RELAY_TRANSPORT_VERSION, type DeviceIdentity, type DirectQueueBudget } from "@bosun/identity";
import { b64u, isRelayLoopback, MAX_DIRECT_BYTES, relayAuthResponse } from "@bosun/protocol";

export type RelayMessage = Record<string, unknown> & { t?: unknown };

export type RelaySettings = { url: string; token?: string; liveRelayUrl?: string; openSocket?: (url: string) => WebSocket };

export type RelayClientOptions = { url: string; liveRelayUrl?: string; openSocket?: (url: string) => WebSocket } & (
  { token: string; deviceAuth?: never } | { token?: never; deviceAuth: { account: string; device: DeviceIdentity } }
) & {
  deviceId: string;
  log: (line: string) => void;
  /** Called after `welcome`. */
  onSession: (online: unknown, metaResume: boolean, metaCompact: boolean, push: boolean) => void;
  onMessage: (msg: RelayMessage) => void;
  onDisconnect?: (code: number, reason: string) => void;
  directReady?: () => boolean;
  directPeer?: (device: string) => boolean;
  directQueueBudget?: DirectQueueBudget;
  onDirectLoss?: () => void;
  onDirectPeer?: (device: string, online: boolean) => void;
  /** Backoff tuning, mostly for tests. */
  minDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
};

const RESTART_DELAY_MS = 1_000;
const UNAUTHORIZED_DELAY_MS = 60_000;

/** `wss://host` and `wss://host/` mean the relay's `/ws` endpoint. */
export function relayEndpoint(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "wss:" && !(u.protocol === "ws:" && isRelayLoopback(u.hostname))) {
    throw new Error("relay URL must be wss:// or loopback ws://");
  }
  if (u.pathname === "" || u.pathname === "/") u.pathname = "/ws";
  return u.toString();
}

export function deviceAuth(msg: RelayMessage, url: string, account: string, device: DeviceIdentity) {
  return relayAuthResponse(msg, url, account, device.device, device.sign.seed);
}

export class RelayClient {
  private ws: WebSocket | null = null;
  private session = false;
  private stopped = true;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly endpoint: string;
  private direct: LiveRelayConnection | undefined;
  private directMode = false;
  private directOrigin: string | undefined;
  private threadDelete = false;

  constructor(private readonly opts: RelayClientOptions) {
    this.endpoint = relayEndpoint(opts.url);
  }

  /** True between `welcome` and the socket closing. */
  get connected(): boolean {
    return this.session && this.ws?.readyState === WebSocket.OPEN;
  }

  get splitDirect(): boolean { return this.directMode; }

  get supportsThreadDelete(): boolean { return this.connected && this.threadDelete; }

  directAuthority(): { issuer: string; audience: string } | undefined {
    if (!this.connected || !this.directOrigin) return;
    const account = new URL(this.endpoint);
    account.protocol = account.protocol === "wss:" ? "https:" : "http:";
    return { issuer: account.origin, audience: this.directOrigin };
  }

  dropDirectPeer(device: string): void { this.direct?.dropPeer(device); }

  cancelDirect(ids: ReadonlySet<string>): void { this.direct?.cancel(ids); }

  startDirect(): void { this.direct?.start(); }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.direct?.stop();
    this.direct = undefined;
    this.ws?.close(1000, "bye");
    this.ws = null;
    this.session = false;
    this.threadDelete = false;
  }

  /** Close the current socket (it reconnects unless stopped). Used on protocol timeouts. */
  reset(reason: string): void {
    this.opts.log(`relay reset (${reason})`);
    this.direct?.stop();
    this.ws?.close(4000, reason.slice(0, 60));
  }

  /** Send one control message; false if there is no session. */
  send(message: unknown): boolean {
    return this.sendText(JSON.stringify(message));
  }

  /** Send exact text (authenticated envelopes are sent as stored, protocol §2); false if there is no session. */
  sendText(text: string): boolean {
    const ws = this.ws;
    if (!ws || !this.connected) return false;
    ws.send(text);
    return true;
  }

  get ephemeralWritable(): boolean {
    return this.connected && this.ws!.bufferedAmount <= 128 * 1024;
  }

  sendEphemeral(text: string): boolean {
    const ws = this.ws;
    if (!ws || !this.ephemeralWritable || ws.bufferedAmount + Buffer.byteLength(text) > 640 * 1024) return false;
    try { ws.send(text); return true; } catch { return false; }
  }

  /** Live only. A stream cannot build a WebSocket queue or outlive its connection. */
  sendDirect(text: string, expiresAt?: number): boolean {
    if (this.directMode) return this.direct?.send(text, expiresAt) ?? false;
    const ws = this.ws;
    if (!this.opts.deviceAuth || !ws || !this.connected || text.length > MAX_DIRECT_BYTES ||
        ws.bufferedAmount + text.length > 2 * MAX_DIRECT_BYTES) return false;
    return this.sendText(text);
  }

  private connect(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = this.opts.openSocket ? this.opts.openSocket(this.endpoint) : new WebSocket(this.endpoint);
    } catch {
      this.schedule(undefined);
      return;
    }
    this.ws = ws;
    this.session = false;
    this.directMode = false;
    this.directOrigin = undefined;
    const signature = this.opts.deviceAuth;
    let challenged = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      ws.send(JSON.stringify(signature
        ? { v: 0, t: "hello", account: signature.account, device: signature.device.device, mode: "device",
          ...(this.opts.liveRelayUrl && { relayTransportVersion: RELAY_TRANSPORT_VERSION }) }
        : { v: 0, t: "hello", device: this.opts.deviceId, token: this.opts.token }));
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      let msg: RelayMessage;
      try {
        msg = JSON.parse(String(event.data)) as RelayMessage;
      } catch {
        this.opts.log("relay sent invalid JSON");
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      if (msg.t === "challenge") {
        if (!signature || challenged || this.session) return ws.close(4000, "unexpected challenge");
        try {
          ws.send(JSON.stringify(deviceAuth(msg, this.endpoint, signature.account, signature.device)));
          challenged = true;
        } catch {
          ws.close(4000, "invalid relay challenge");
        }
        return;
      }
      if (msg.t === "welcome") {
        if (this.session || (signature && !challenged)) return ws.close(4000, "unexpected welcome");
        this.session = true;
        this.threadDelete = hasThreadDeleteWelcome(msg, signature ? "device" : undefined);
        this.attempt = 0;
        if (signature) this.configureDirect(ws, msg, signature);
        this.opts.log("relay connected");
        this.opts.onSession(msg.online, msg.metaResume === true, msg.metaCompact === true, msg.push === true);
        return;
      }
      if (!this.session) return;
      if (msg.t === "relay_token") {
        this.direct?.receiveToken(msg);
      } else if (!(this.directMode && (msg.t === "device_direct" ||
          (msg.t === "error" && msg.code === "direct_unavailable" && msg.reason !== "upgrade_required")))) {
        this.opts.onMessage(msg);
      }
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      const hadSession = this.session;
      this.ws = null;
      this.session = false;
      this.threadDelete = false;
      this.direct?.stop();
      this.direct = undefined;
      if (hadSession) this.opts.log(`relay disconnected ${relayCloseDiagnostic(event.code, event.reason)}`);
      this.opts.onDisconnect?.(event.code, event.reason);
      this.schedule(event.code);
    };
    ws.onerror = () => {
      // onclose follows; nothing to log here (errors can carry the URL).
    };
  }

  private configureDirect(ws: WebSocket, welcome: RelayMessage, identity: NonNullable<RelayClientOptions["deviceAuth"]>): void {
    const offer = directRelayOffer(welcome, this.endpoint, this.opts.liveRelayUrl, true);
    if (offer.kind === "legacy") return;
    this.directMode = true;
    if (offer.kind === "unavailable") {
      this.opts.log(`live relay unavailable code=${offer.code}`);
      return;
    }
    this.directOrigin = offer.origin;
    let online = false;
    this.direct = new LiveRelayConnection({
      origin: offer.origin, account: identity.account, device: identity.device.device,
      sign: digest => b64u(ed25519Sign(identity.device.sign.seed, digest)),
      ready: () => this.ws === ws && this.connected && this.opts.directReady?.() === true,
      requestToken: () => this.send({ v: 0, t: "relay_token_request" }),
      ...(this.opts.directQueueBudget && { queueBudget: this.opts.directQueueBudget }),
      log: this.opts.log,
      onState: () => {
        if (online && !this.direct?.connected) this.opts.onDirectLoss?.();
        online = this.direct?.connected === true;
      },
      onPeer: (device, online) => {
        if (this.opts.directPeer?.(device)) this.opts.onDirectPeer?.(device, online);
      },
      onMessage: message => {
        if (message.t === "device_direct") {
          const cmd = message.cmd as { from?: unknown } | null;
          if (typeof cmd?.from !== "string" || !this.opts.directPeer?.(cmd.from)) return;
        }
        this.opts.onMessage(message);
      },
    });
  }

  private schedule(code: number | undefined): void {
    if (this.stopped) return;
    let delay: number;
    if (code === 1012) {
      delay = RESTART_DELAY_MS * (0.5 + this.rand());
    } else if (code === 4401 || code === 4403) {
      this.opts.log(`relay refused authentication code=${code}; retrying in 60 s`);
      delay = UNAUTHORIZED_DELAY_MS;
    } else {
      const min = this.opts.minDelayMs ?? 500;
      const max = this.opts.maxDelayMs ?? 30_000;
      const cap = Math.min(max, min * 2 ** this.attempt);
      this.attempt = Math.min(this.attempt + 1, 30);
      // Full jitter, but never below `min` (1013 asks us to back off).
      delay = Math.max(min, cap * this.rand());
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private rand(): number {
    return (this.opts.random ?? Math.random)();
  }
}
