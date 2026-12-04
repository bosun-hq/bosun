import { machineDirectAuthDigest } from "@bosun/crypto";
import { DirectSendQueue, type DirectQueueBudget } from "@bosun/identity";
import { b64u, fromB64u, isDirectId, isTerminalEnvelopeId, MAX_DIRECT_BYTES, type DirectLanEndpoint } from "@bosun/protocol";
import { isObject, type RelayMessage } from "./relay-pages";

export type PrivateSocket = {
  send(raw: string): boolean;
  next(): Promise<{ t: "text"; text: string } | { t: "close" }>;
  close(): void;
};

export type OpenPrivateSocket = (endpoint: DirectLanEndpoint, timeoutMs: number) => Promise<
  { state: "connected"; socket: PrivateSocket } | { state: "pin_mismatch" | "permission_waiting" | "unavailable" }
>;

const PROBE_MS = 750;
const RETRY_PROBE_MS = 5000;
const MAX_PROBING_PEERS = 8;
const MAX_WAITING_BYTES = 64 * 1024;
const MAX_PEER_FRAMES = 32;
const encode = new TextEncoder();

type Token = { raw: string; expires: number };
type Offer = { seq: number; endpoints: readonly DirectLanEndpoint[] };
type Frame = { id: string; bytes: number; text: string; deadline: number; admitted?: () => void };
type Route = {
  offer: Offer;
  selected?: "relay" | PrivateConnection;
  probe?: Promise<void>;
  blocked: Map<string, number>;
  waiting: Frame[];
  bytes: number;
  retryAt: number;
};

type Options = {
  account: string;
  device: string;
  sign: (digest: Uint8Array) => string;
  ready: (machine: string) => boolean;
  hasInventory: (machine: string) => boolean;
  openSocket: OpenPrivateSocket;
  initiallyUnconfirmedPermission: boolean;
  budget: DirectQueueBudget;
  pinMismatches?: Map<string, Map<string, number>>;
  requestToken: () => boolean;
  sendRelay: (text: string, deadline: number, admitted?: () => void) => boolean;
  routeChanged: (machine: string) => void;
  onUnavailable: (id: string) => void;
  onFrame: (machine: string, message: RelayMessage, bytes: number) => boolean;
};

export class PrivateDirectRoutes {
  private readonly routes = new Map<string, Route>();
  private readonly awaitingToken = new Set<(token: Token | undefined) => void>();
  private currentToken: Token | undefined;
  private stopped = false;
  private permissionWaiting = false;
  private nextPermissionProbe = 0;
  private permissionUnknown: boolean;
  private probing = 0;

  constructor(private readonly options: Options) {
    this.permissionUnknown = options.initiallyUnconfirmedPermission;
  }

  inventory(machine: string, seq: number, endpoints: readonly DirectLanEndpoint[]): void {
    let route = this.routes.get(machine);
    if (route && route.offer.seq >= seq) return;
    if (!route) {
      if (!endpoints.length) return;
      route = { offer: { seq, endpoints }, blocked: new Map(this.options.pinMismatches?.get(machine)), waiting: [], bytes: 0, retryAt: 0 };
      this.routes.set(machine, route);
      return;
    }
    route.offer = { seq, endpoints };
    route.retryAt = 0;
    for (const origin of route.blocked.keys()) if (!endpoints.some(endpoint => endpoint.origin === origin)) route.blocked.delete(origin);
    const mismatches = this.options.pinMismatches?.get(machine);
    if (mismatches) {
      for (const [origin, failedSeq] of mismatches) if (seq > failedSeq && !endpoints.some(endpoint => endpoint.origin === origin)) mismatches.delete(origin);
      if (!mismatches.size) this.options.pinMismatches?.delete(machine);
    }
    const selected = route.selected;
    if (selected && selected !== "relay") {
      if (!endpoints.some(endpoint => sameEndpoint(endpoint, selected.endpoint))) selected.close();
    }
  }

  forget(machine: string): void {
    const route = this.routes.get(machine);
    if (!route) return;
    this.routes.delete(machine);
    if (route.selected && route.selected !== "relay") {
      route.selected.close();
      if (!this.stopped) this.options.routeChanged(machine);
    }
    this.drain(route, () => false);
  }

  revalidate(): void {
    for (const machine of this.routes.keys()) {
      if (!this.options.ready(machine) || !this.options.hasInventory(machine)) this.forget(machine);
    }
  }

  stop(): void {
    this.stopped = true;
    this.currentToken = undefined;
    this.permissionWaiting = false;
    for (const resolve of this.awaitingToken) resolve(undefined);
    for (const machine of this.routes.keys()) this.forget(machine);
  }

  receiveToken(raw: unknown): void {
    if (this.stopped || typeof raw !== "string" || raw.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(raw)) return;
    let expires: number;
    try {
      const body: unknown = JSON.parse(new TextDecoder().decode(fromB64u(raw.split(".")[1]!)));
      if (!isObject(body) || !Number.isSafeInteger(body.exp) || typeof body.exp !== "number") return;
      expires = body.exp * 1000;
    } catch { return; }
    if (expires <= Date.now() || expires <= (this.currentToken?.expires ?? 0)) return;
    const token = this.currentToken = { raw, expires };
    for (const resolve of this.awaitingToken) resolve(token);
    for (const route of this.routes.values()) if (route.selected !== "relay") route.selected?.updateToken(token);
  }

  usesRelay(machine: string): boolean {
    const selected = this.routes.get(machine)?.selected;
    return !selected || selected === "relay";
  }

  currentRoute(machine: string): (() => boolean) | undefined {
    const selected = this.routes.get(machine)?.selected;
    if (!selected || selected === "relay") return;
    return () => this.routes.get(machine)?.selected === selected && selected.connected;
  }

  available(machine: string, relayAvailable: boolean): boolean {
    const route = this.routes.get(machine);
    return !this.stopped && this.options.ready(machine) && (relayAvailable || !!route &&
      (route.selected !== "relay" && !!route.selected?.connected || this.canProbe(route)));
  }

  cancel(machine: string, ids: ReadonlySet<string>): void {
    const route = this.routes.get(machine);
    if (!route) return;
    route.waiting = route.waiting.filter(frame => {
      if (!ids.has(frame.id)) return true;
      route.bytes -= frame.bytes;
      this.options.budget.release(frame.bytes);
      return false;
    });
    if (route.selected && route.selected !== "relay") route.selected.cancel(ids);
  }

  send(machine: string, id: string, text: string, deadline = Infinity, admitted?: () => void): boolean {
    if (this.stopped || !this.options.ready(machine)) return false;
    const route = this.routes.get(machine);
    if (!route) return this.options.sendRelay(text, deadline, admitted);
    if (route.selected && route.selected !== "relay") return route.selected.send(text, deadline, admitted);
    if (this.permissionWaiting) {
      route.selected = "relay";
      if (Date.now() >= this.nextPermissionProbe && this.canProbe(route)) {
        this.nextPermissionProbe = Date.now() + 1000;
        this.startProbe(machine, route);
      }
      return this.options.sendRelay(text, deadline, admitted);
    }
    if (!this.canProbe(route)) {
      route.selected = "relay";
      return this.options.sendRelay(text, deadline, admitted);
    }
    // An operation on a previously selected relay route keeps using that route
    // until a successful probe. Its frames are never copied to the private path.
    if (route.selected === "relay" || this.permissionUnknown) {
      route.selected = "relay";
      this.startProbe(machine, route);
      return this.options.sendRelay(text, deadline, admitted);
    }
    const bytes = encode.encode(text).byteLength;
    if (bytes > MAX_DIRECT_BYTES || route.waiting.length >= MAX_PEER_FRAMES || route.bytes + bytes > MAX_WAITING_BYTES ||
        !this.options.budget.reserve(bytes)) return false;
    route.waiting.push({ id, text, bytes, deadline, ...(admitted && { admitted }) });
    route.bytes += bytes;
    this.startProbe(machine, route);
    return true;
  }

  private canProbe(route: Route): boolean {
    return !!route.probe || Date.now() >= route.retryAt && this.probing < MAX_PROBING_PEERS &&
      route.offer.endpoints.some(({ origin }) => (route.blocked.get(origin) ?? 0) < route.offer.seq);
  }

  private startProbe(machine: string, route: Route): void {
    if (route.probe) return;
    const offer = route.offer;
    this.probing++;
    route.probe = this.probe(machine, route, offer).finally(() => {
      this.probing--;
      delete route.probe;
      if (route.waiting.length && this.routes.get(machine) === route) {
        if (this.canProbe(route)) this.startProbe(machine, route);
        else this.drain(route, this.options.sendRelay);
      }
    });
  }

  private async probe(machine: string, route: Route, offer: Offer): Promise<void> {
    const deadline = Date.now() + PROBE_MS;
    const candidates = offer.endpoints.filter(({ origin }) => (route.blocked.get(origin) ?? 0) < offer.seq);
    const current = () => !this.stopped && this.routes.get(machine) === route && route.offer === offer && this.options.ready(machine);
    const candidate = await this.dial(candidates, deadline, (origin, pending) => {
      if (!current()) return;
      if (pending) {
        this.permissionWaiting = true;
        this.nextPermissionProbe = Date.now() + 1000;
      }
      else {
        route.blocked.set(origin, offer.seq);
        const mismatches = this.options.pinMismatches?.get(machine) ?? new Map<string, number>();
        mismatches.set(origin, offer.seq);
        this.options.pinMismatches?.set(machine, mismatches);
      }
    });
    if (candidate && !current()) { candidate.socket.close(); return; }
    if (candidate) {
      this.permissionUnknown = false;
      this.permissionWaiting = false;
      const connection = new PrivateConnection(candidate.endpoint, machine, candidate.socket, this.options, () => {
        if (this.routes.get(machine) !== route || route.selected !== connection) return;
        route.selected = "relay";
        route.retryAt = Date.now() + RETRY_PROBE_MS;
        this.options.routeChanged(machine);
      });
      try {
        if (await connection.open(deadline, () => this.token(deadline), current) && current()) {
          const replacingRelay = route.selected === "relay";
          route.selected = connection;
          if (replacingRelay) this.options.routeChanged(machine);
          this.drain(route, (text, expires, admitted) => connection.send(text, expires, admitted));
          connection.read();
          return;
        }
      } catch { /* Fail closed on malformed or unavailable native connections. */ }
      connection.close();
    }
    if (!current()) return;
    route.selected = "relay";
    route.retryAt = Date.now() + RETRY_PROBE_MS;
    this.drain(route, this.options.sendRelay);
  }

  private dial(endpoints: readonly DirectLanEndpoint[], deadline: number,
    mark: (origin: string, permission: boolean) => void): Promise<{ endpoint: DirectLanEndpoint; socket: PrivateSocket } | undefined> {
    return new Promise(resolve => {
      let pending = endpoints.length;
      let complete = false;
      const finish = (value?: { endpoint: DirectLanEndpoint; socket: PrivateSocket }) => {
        if (complete) { value?.socket.close(); return; }
        complete = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
      if (!pending) finish();
      // Race only the pinned TLS upgrades. Exactly one socket can send client authentication.
      for (const endpoint of endpoints) void this.options.openSocket(endpoint, Math.max(1, deadline - Date.now())).then(result => {
        if (result.state === "connected") finish({ endpoint, socket: result.socket });
        else if (result.state === "pin_mismatch") mark(endpoint.origin, false);
        else if (!complete && result.state === "permission_waiting") mark(endpoint.origin, true);
      }).catch(() => {}).finally(() => { if (--pending === 0) finish(); });
    });
  }

  private token(deadline: number): Promise<Token | undefined> {
    if (this.currentToken && this.currentToken.expires > deadline) return Promise.resolve(this.currentToken);
    if (!this.options.requestToken()) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const receive = (token: Token | undefined) => {
        clearTimeout(timer);
        this.awaitingToken.delete(receive);
        resolve(token);
      };
      const timer = setTimeout(() => receive(undefined), Math.max(0, deadline - Date.now()));
      this.awaitingToken.add(receive);
    });
  }

  private drain(route: Route, send: Options["sendRelay"]): void {
    const waiting = route.waiting.splice(0);
    this.options.budget.release(route.bytes);
    route.bytes = 0;
    for (const frame of waiting) {
      if (frame.deadline <= Date.now() || !send(frame.text, frame.deadline, frame.admitted)) this.options.onUnavailable(frame.id);
    }
  }
}

function sameEndpoint(left: DirectLanEndpoint, right: DirectLanEndpoint): boolean {
  return left.origin === right.origin && left.spkiSha256 === right.spkiSha256;
}

function challenge(message: RelayMessage | undefined, machine: string, origin: string): { nonce: string; at: number } | undefined {
  if (message?.t !== "challenge" || message.machine !== machine || message.origin !== origin || Object.keys(message).length !== 6 ||
      typeof message.at !== "number" || !Number.isSafeInteger(message.at) || Math.abs(Date.now() - message.at) > 5000 || typeof message.nonce !== "string") return;
  try {
    const nonce = fromB64u(message.nonce);
    if (nonce.length === 32 && b64u(nonce) === message.nonce) return { nonce: message.nonce, at: message.at };
  } catch { /* Unrecognized challenge never receives a reply. */ }
}

class PrivateConnection {
  private expiry = 0;
  private refresh = 0;
  private stopped = false;
  private expiration?: ReturnType<typeof setTimeout>;
  private renewal?: ReturnType<typeof setTimeout>;
  private readonly queue: DirectSendQueue;

  constructor(readonly endpoint: DirectLanEndpoint, private readonly machine: string, private readonly socket: PrivateSocket,
    private readonly options: Options, private readonly onClose: () => void) {
    this.queue = new DirectSendQueue({
      ready: () => this.connected, write: text => this.socket.send(text), onFailure: id => this.options.onUnavailable(id), budget: this.options.budget,
    });
  }

  get connected(): boolean { return !this.stopped && Date.now() < this.expiry && this.options.ready(this.machine); }

  async open(deadline: number, token: () => Promise<Token | undefined>, current: () => boolean): Promise<boolean> {
    const timer = setTimeout(() => this.close(), Math.max(0, deadline - Date.now()));
    const { account, device, sign } = this.options;
    try {
      if (!current() || !this.write({ v: 0, t: "hello", mode: "device", account, device, machine: this.machine })) return false;
      const proof = challenge((await this.next())?.message, this.machine, this.endpoint.origin);
      if (!proof || this.stopped || !current()) return false;
      const credential = await token();
      if (!credential || this.stopped || !current() || Date.now() >= deadline) return false;
      const sig = sign(machineDirectAuthDigest({ account, device, machine: this.machine, origin: this.endpoint.origin, ...proof }));
      if (!this.write({ v: 0, t: "auth", token: credential.raw, sig })) return false;
      const welcome = (await this.next())?.message;
      if (welcome?.t !== "welcome" || Object.keys(welcome).length !== 2 || !this.write({ v: 0, t: "direct_flow", version: 1 })) return false;
      const flow = (await this.next())?.message;
      if (flow?.t !== "direct_flow_ready" || flow.version !== 1 || Object.keys(flow).length !== 3 || Date.now() >= deadline) return false;
      this.schedule(credential.expires);
      return this.connected;
    } finally { clearTimeout(timer); }
  }

  send(text: string, deadline: number, admitted?: () => void): boolean {
    return this.connected && this.queue.send(text, deadline, admitted);
  }

  cancel(ids: ReadonlySet<string>): void { this.queue.cancel(ids); }

  read(): void {
    void this.receive().catch(() => {}).finally(() => this.close());
  }

  updateToken(token: Token): void {
    if (!this.connected || token.expires <= Math.max(this.expiry, this.refresh)) return;
    this.refresh = token.expires;
    if (!this.write({ v: 0, t: "relay_refresh", token: token.raw })) this.close();
  }

  close(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.expiration);
    clearTimeout(this.renewal);
    this.queue.clear();
    this.socket.close();
    this.onClose();
  }

  private schedule(expiry: number): void {
    this.expiry = expiry;
    clearTimeout(this.expiration);
    clearTimeout(this.renewal);
    const remaining = expiry - Date.now();
    this.expiration = setTimeout(() => this.close(), Math.max(0, remaining));
    this.renewal = setTimeout(() => { if (this.connected) this.options.requestToken(); }, Math.max(1000, remaining / 2));
  }

  private async receive(): Promise<void> {
    while (this.connected) {
      const frame = await this.next();
      if (!frame || !this.connected) return;
      const { message, bytes } = frame;
      if (message.t === "relay_refreshed") {
        if (Object.keys(message).length !== 3 || message.exp !== this.refresh / 1000 || !this.refresh) return;
        const expiry = this.refresh;
        this.refresh = 0;
        this.schedule(expiry);
        continue;
      }
      if (this.queue.receive(message)) continue;
      const cmd = message.cmd;
      if (message.t !== "device_direct" || Object.keys(message).length !== 3 || !isObject(cmd) ||
          cmd.from !== this.machine || cmd.to !== this.options.device || !(isDirectId(cmd.id) || isTerminalEnvelopeId(cmd.id))) return;
      const response = this.options.onFrame(this.machine, message, bytes)
        ? { v: 0, t: "forwarded", id: cmd.id }
        : { v: 0, t: "error", code: "busy", id: cmd.id, retryAfterMs: 100 };
      if (!this.write(response)) return;
    }
  }

  private write(message: Record<string, unknown>): boolean {
    return !this.stopped && this.socket.send(JSON.stringify(message));
  }

  private async next(): Promise<{ message: RelayMessage; bytes: number } | undefined> {
    const event = await this.socket.next();
    if (event.t !== "text") return;
    const bytes = encode.encode(event.text).byteLength;
    if (bytes > MAX_DIRECT_BYTES) return;
    const message: unknown = JSON.parse(event.text);
    if (isObject(message) && message.v === 0 && typeof message.t === "string") return { message: message as RelayMessage, bytes };
  }
}
