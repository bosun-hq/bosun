// Same-host Unix-socket WebSocket adapter, zero-TCP local blob transport, and signed-in failover socket (protocol §11.15).
// - Signed-out local mode uses LocalSocketWebSocket + createLocalSocketBlobFetch (zero TCP, zero network).
// - Signed-in mode uses DualPathWebSocket: single-active primary-with-failover transport (never multiplexes
//   concurrent raw hello/challenge/welcome/*_end handshakes across two relays under one RelayConnection),
//   with signature-bound envelope deduplication across failover generations.
import { b64u, fromB64u } from "@bosun/protocol";

export const LOCAL_RELAY_URL = "ws://127.0.0.1/ws";
const LOCAL_BLOB_CHUNK_BYTES = 512 * 1024;
const LOCAL_BLOB_RPC_TIMEOUT_MS = 10_000;

export interface NativeLocalRelayBridge {
  connectLocalRelay(path?: string | null): Promise<number>;
  send(id: number, text: string): Promise<void>;
  receive(id: number): Promise<string | null>;
  close(id: number): Promise<void>;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isNonNegativeSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Deterministic, signature-bound deduplication key for immutable signed protocol envelopes.
 * Requires a non-empty `sig` on every envelope type so unsigned/malformed frames NEVER produce a key
 * and cannot poison valid signed frames arriving later.
 */
export function envelopeDedupeKey(raw: string): string | null {
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    msg = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const sig = msg.sig;
  if (!isNonEmptyString(sig)) return null;
  switch (msg.t) {
    case "rec":
      if (isNonEmptyString(msg.thread) && isNonNegativeSafeInt(msg.epoch) && isNonNegativeSafeInt(msg.seq)) {
        return `rec:${msg.thread}:${msg.epoch}:${msg.seq}:${sig}`;
      }
      return null;
    case "cmd":
      if (isNonEmptyString(msg.from) && isNonEmptyString(msg.id)) {
        return `cmd:${msg.from}:${msg.id}:${sig}`;
      }
      return null;
    case "dev":
      if (isNonEmptyString(msg.account) && isNonNegativeSafeInt(msg.seq)) {
        return `dev:${msg.account}:${msg.seq}:${sig}`;
      }
      return null;
    case "grant":
      if (isNonEmptyString(msg.scope) && isNonEmptyString(msg.key) && isNonEmptyString(msg.to)) {
        return `grant:${msg.scope}:${msg.key}:${msg.to}:${sig}`;
      }
      return null;
    case "disc":
      if (isNonEmptyString(msg.author) && isNonNegativeSafeInt(msg.seq)) {
        return `disc:${msg.author}:${msg.seq}:${sig}`;
      }
      return null;
    case "meta":
      // MetaEnvelope carries `{ t: "meta", thread, body, sig }` (no `id` field).
      if (isNonEmptyString(msg.thread) && isNonEmptyString(msg.body)) {
        return `meta:${msg.thread}:${sig}`;
      }
      return null;
    default:
      return null;
  }
}

export class BoundedDedupeSet {
  private readonly seen = new Set<string>();

  constructor(private readonly maxEntries = 4096) {}

  /** Returns true if key was already seen; otherwise records it and returns false (O(1) LRU eviction). */
  hasOrAdd(key: string): boolean {
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    if (this.seen.size > this.maxEntries) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }
}

async function receiveLocalLine(
  bridge: NativeLocalRelayBridge,
  id: number,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("local_blob_aborted");
    const line = await bridge.receive(id);
    if (line !== null) {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      throw new Error("local_blob_invalid_response");
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error("local_blob_timeout");
}

function readHeader(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === target) return v;
    }
    return null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

async function bodyToUint8Array(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (typeof Blob !== "undefined" && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new TypeError("Unsupported local blob request body");
}

/**
 * Zero-TCP `fetch` implementation for `BlobTransfer` in local mode (§11.15 / C2).
 * Streams encrypted blob PUT/GET chunks over `local-relay.sock` using `local_blob_put` / `local_blob_get`,
 * and refuses any non-`https://127.0.0.1/v0/blobs/...` URL so zero TCP/network traffic can ever occur.
 */
export function createLocalSocketBlobFetch(
  bridge: NativeLocalRelayBridge,
  socketPath?: string | null,
): typeof fetch {
  const localFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.hostname !== "127.0.0.1" || !url.pathname.startsWith("/v0/blobs/")) {
      throw new TypeError("Local mode forbids network blob fetch outside local-relay.sock");
    }
    const blob = url.pathname.slice("/v0/blobs/".length);
    if (!blob || blob.includes("/")) {
      return new Response(null, { status: 400 });
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw new Error("local_blob_aborted");

    const id = await bridge.connectLocalRelay(socketPath ?? null);
    try {
      if (method === "PUT") {
        const auth = readHeader(init?.headers, "authorization")
          ?? (input instanceof Request ? input.headers.get("authorization") : null)
          ?? "";
        const ticket = auth.startsWith("Bosun-Ticket ") ? auth.slice("Bosun-Ticket ".length).trim() : "";
        if (!ticket) return new Response(null, { status: 403 });
        const bytes = await bodyToUint8Array(init?.body);
        if (bytes.byteLength === 0) {
          await bridge.send(id, JSON.stringify({
            v: 0, t: "local_blob_put", blob, ticket, offset: 0, data: "", final: true,
          }));
          const reply = await receiveLocalLine(bridge, id, LOCAL_BLOB_RPC_TIMEOUT_MS, signal);
          if (reply.t !== "local_blob_put_ok") return new Response(null, { status: reply.code === "not_found" ? 404 : 403 });
          return new Response(null, { status: 201 });
        }
        let offset = 0;
        while (offset < bytes.byteLength) {
          const end = Math.min(offset + LOCAL_BLOB_CHUNK_BYTES, bytes.byteLength);
          const final = end >= bytes.byteLength;
          await bridge.send(id, JSON.stringify({
            v: 0,
            t: "local_blob_put",
            blob,
            ticket,
            offset,
            data: b64u(bytes.subarray(offset, end)),
            final,
          }));
          const reply = await receiveLocalLine(bridge, id, LOCAL_BLOB_RPC_TIMEOUT_MS, signal);
          if (reply.t !== "local_blob_put_ok") {
            const status = reply.code === "not_found" ? 404 : reply.code === "conflict" ? 409 : 403;
            return new Response(null, { status });
          }
          offset = end;
        }
        return new Response(null, { status: 201 });
      }

      if (method === "GET") {
        const ticket = url.searchParams.get("ticket") ?? "";
        if (!ticket) return new Response(null, { status: 403 });
        const chunks: Uint8Array[] = [];
        let total = 0;
        let offset = 0;
        for (;;) {
          await bridge.send(id, JSON.stringify({
            v: 0, t: "local_blob_get", blob, ticket, offset, limit: LOCAL_BLOB_CHUNK_BYTES,
          }));
          const reply = await receiveLocalLine(bridge, id, LOCAL_BLOB_RPC_TIMEOUT_MS, signal);
          if (reply.t !== "local_blob_get_ok") {
            return new Response(null, { status: reply.code === "not_found" ? 404 : 403 });
          }
          const chunk = typeof reply.data === "string" && reply.data.length > 0
            ? fromB64u(reply.data)
            : new Uint8Array(0);
          chunks.push(chunk);
          total += chunk.byteLength;
          offset += chunk.byteLength;
          if (reply.done === true) break;
          if (chunk.byteLength === 0) break;
        }
        const combined = new Uint8Array(total);
        let pos = 0;
        for (const chunk of chunks) {
          combined.set(chunk, pos);
          pos += chunk.byteLength;
        }
        return new Response(combined, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(combined.byteLength),
          },
        });
      }

      return new Response(null, { status: 405 });
    } finally {
      await bridge.close(id).catch(() => {});
    }
  };
  return localFetch as typeof fetch;
}

/**
 * WHATWG WebSocket-compatible adapter over the verified native Unix domain socket (`local-relay.sock`).
 * Never opens a TCP port or network socket. Enforces `daemonInstanceId` fencing on `welcome`.
 */
export class LocalSocketWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState: number = LocalSocketWebSocket.CONNECTING;
  bufferedAmount = 0;
  protocol = "";
  extensions = "";
  binaryType: BinaryType = "arraybuffer";
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private handle: number | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private sendChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    readonly url: string,
    private readonly bridge: NativeLocalRelayBridge,
    private readonly opts: {
      socketPath?: string | null;
      expectedInstanceId?: string;
      pollMs?: number;
      onInstanceFenced?: (observedInstanceId?: string) => void;
    } = {},
  ) {
    void this.connect();
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: "open" | "message" | "close" | "error", ev: unknown): void {
    const handler = this[`on${type}` as const] as ((e: unknown) => void) | null;
    if (handler) handler(ev);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  private async connect(): Promise<void> {
    try {
      const id = await this.bridge.connectLocalRelay(this.opts.socketPath ?? null);
      if (this.closed) {
        await this.bridge.close(id).catch(() => {});
        return;
      }
      this.handle = id;
      this.readyState = LocalSocketWebSocket.OPEN;
      this.emit("open", { type: "open" });
      this.schedulePoll(0);
    } catch {
      this.finishClose(1006, "local_relay_unavailable");
    }
  }

  private schedulePoll(delayMs: number): void {
    if (this.closed || this.handle === null) return;
    this.pollTimer = setTimeout(() => { void this.pollOnce(); }, delayMs);
  }

  private welcomeChecked = false;
  private idleStreak = 0;

  private async pollOnce(): Promise<void> {
    this.pollTimer = null;
    if (this.closed || this.handle === null) return;
    const id = this.handle;
    try {
      let drained = 0;
      while (!this.closed && drained < 64) {
        const line = await this.bridge.receive(id);
        if (line === null) break;
        drained++;
        if (this.opts.expectedInstanceId && !this.welcomeChecked) {
          try {
            const parsed = JSON.parse(line) as { t?: unknown; daemonInstanceId?: unknown };
            if (parsed.t === "welcome") {
              this.welcomeChecked = true;
              if (parsed.daemonInstanceId !== this.opts.expectedInstanceId) {
                const observed = typeof parsed.daemonInstanceId === "string" ? parsed.daemonInstanceId : undefined;
                this.opts.onInstanceFenced?.(observed);
                this.close(4409, "instance_fenced");
                return;
              }
            }
          } catch { /* pass through to protocol parser */ }
        }
        this.emit("message", { type: "message", data: line });
      }
      if (drained > 0) {
        this.idleStreak = 0;
        this.schedulePoll(1);
      } else {
        this.idleStreak = Math.min(this.idleStreak + 1, 64);
        const base = this.opts.pollMs ?? 8;
        const delay = this.opts.pollMs !== undefined ? base : (this.idleStreak > 32 ? 32 : base);
        this.schedulePoll(delay);
      }
    } catch {
      this.finishClose(1006, "local_relay_closed");
    }
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== LocalSocketWebSocket.OPEN || this.handle === null) {
      throw new Error("local relay socket is not open");
    }
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    const id = this.handle;
    this.idleStreak = 0;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
      this.schedulePoll(1);
    }
    this.sendChain = this.sendChain.then(async () => {
      if (this.closed || this.handle !== id) return;
      try {
        await this.bridge.send(id, text);
      } catch {
        this.finishClose(1006, "local_relay_send_failed");
      }
    });
  }

  close(code = 1000, reason = ""): void {
    this.finishClose(code, reason);
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const id = this.handle;
    this.handle = null;
    this.readyState = LocalSocketWebSocket.CLOSED;
    if (id !== null) void this.bridge.close(id).catch(() => {});
    this.emit("close", { type: "close", code, reason, wasClean: code === 1000 });
  }
}

export interface DualPathOptions {
  /** Primary same-host local socket. */
  openLocal: () => WebSocket;
  /** Optional cloud relay fallback socket (omitted in signed-out local mode so zero network traffic occurs). */
  openCloud?: () => WebSocket;
  /** Which path to try first (defaults to `"local"`). */
  preferredPath?: "local" | "cloud";
  /** Optional shared dedupe window across reconnect/failover generations. */
  dedupe?: BoundedDedupeSet;
  /** Retained for caller compatibility; routing always uses the single active transport. */
  isLocalMachineDevice?: (deviceId: string) => boolean;
}

/**
 * Single-active primary-with-failover WebSocket for signed-in local + cloud transport (§11.15 / R1-H5).
 * Only ONE underlying socket is active per RelayConnection session so raw handshakes
 * (`hello` / `challenge` / `auth` / `welcome` / `*_end`) are NEVER multiplexed across two relays.
 * - Tries the preferred path first (`local` by default).
 * - If the preferred path fails BEFORE opening and a fallback path exists, cleanly fails over before
 *   emitting `"open"` or `"close"`.
 * - If the active socket closes AFTER opening, closes cleanly so RelayConnection performs a fresh
 *   protocol handshake on reconnect.
 * - Deduplicates signed inbound envelopes using signature-bound keys (optionally shared across failovers).
 */
export class DualPathWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState: number = DualPathWebSocket.CONNECTING;
  bufferedAmount = 0;
  protocol = "";
  extensions = "";
  binaryType: BinaryType = "arraybuffer";
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  private readonly dedupe: BoundedDedupeSet;
  private readonly order: ("local" | "cloud")[];
  private activeWs: WebSocket | null = null;
  private activeKind: "local" | "cloud" | null = null;
  private attemptIndex = 0;
  private opened = false;
  private closed = false;
  /** Number of duplicate signed envelopes suppressed across reconnect/failover paths. */
  duplicatesSuppressed = 0;

  constructor(readonly url: string, private readonly opts: DualPathOptions) {
    this.dedupe = opts.dedupe ?? new BoundedDedupeSet();
    if (opts.preferredPath === "cloud" && opts.openCloud) {
      this.order = ["cloud", "local"];
    } else if (opts.openCloud) {
      this.order = ["local", "cloud"];
    } else {
      this.order = ["local"];
    }
    this.connectNext();
  }

  get activePath(): "local" | "cloud" | null {
    return this.opened && !this.closed ? this.activeKind : null;
  }

  get localConnected(): boolean {
    return this.opened && !this.closed && this.activeKind === "local";
  }

  get cloudConnected(): boolean {
    return this.opened && !this.closed && this.activeKind === "cloud";
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: "open" | "message" | "close" | "error", ev: unknown): void {
    const handler = this[`on${type}` as const] as ((e: unknown) => void) | null;
    if (handler) handler(ev);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  private connectNext(): void {
    if (this.closed) return;
    while (this.attemptIndex < this.order.length) {
      const path = this.order[this.attemptIndex++]!;
      let ws: WebSocket;
      try {
        ws = path === "local" ? this.opts.openLocal() : this.opts.openCloud!();
      } catch {
        continue;
      }
      this.attach(path, ws);
      return;
    }
    this.finishClose(1006, "all_paths_failed");
  }

  private attach(path: "local" | "cloud", ws: WebSocket): void {
    this.activeWs = ws;
    this.activeKind = path;

    ws.onopen = () => {
      if (this.closed || this.activeWs !== ws) {
        try { ws.close(); } catch {}
        return;
      }
      this.opened = true;
      this.readyState = DualPathWebSocket.OPEN;
      this.emit("open", { type: "open" });
    };

    ws.onmessage = (ev) => {
      if (this.closed || this.activeWs !== ws) return;
      const text = typeof ev.data === "string" ? ev.data : String(ev.data);
      const key = envelopeDedupeKey(text);
      if (key !== null && this.dedupe.hasOrAdd(key)) {
        this.duplicatesSuppressed++;
        return;
      }
      this.emit("message", { type: "message", data: text });
    };

    ws.onclose = (ev) => {
      if (this.activeWs !== ws) return;
      this.activeWs = null;
      this.activeKind = null;
      if (this.closed) return;
      // If the preferred path failed BEFORE opening, transparently fail over to the backup path.
      if (!this.opened && this.attemptIndex < this.order.length) {
        this.connectNext();
        return;
      }
      // Once open, a close tears down the session cleanly so RelayConnection performs a fresh handshake.
      this.finishClose(ev.code ?? 1006, ev.reason ?? "");
    };

    ws.onerror = () => {
      // Underlying close handler decides failover vs terminal close.
    };
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== DualPathWebSocket.OPEN || !this.activeWs) {
      throw new Error("dual-path socket is not open");
    }
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    this.activeWs.send(text);
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const ws = this.activeWs;
    this.activeWs = null;
    this.activeKind = null;
    this.finishClose(code, reason);
    try { ws?.close(code, reason); } catch {}
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = DualPathWebSocket.CLOSED;
    this.emit("close", { type: "close", code, reason, wasClean: code === 1000 });
  }
}
