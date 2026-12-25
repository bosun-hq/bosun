// The servers that a thread's agent started, over the live `tun_` messages of protocol §5.8.
import {
  b64u, directId, fromB64u, PORT_REQUEST_MS, ProtocolError,
  type DiscoveredPort, type PortBody, type PortFrame, type PortLease, type PortReply, type PortRequest,
} from "@bosun/protocol";
import type { DevelopmentServer, DevelopmentServerPage, MachineId, ThreadId } from "./types.ts";
import { developmentPortError } from "./models/development-servers.ts";

const MAX_PAGE_BYTES = 512 * 1024;
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_REDIRECTS = 3;
const PAGE_TIMEOUT_MS = 20_000;
/** An offer with less time left may expire on its way to the machine. */
const FRESH_MS = 2_000;

type Target = { machineId: MachineId; threadId: ThreadId };
type Send = (machineId: MachineId, id: string, body: PortBody) => boolean;
type Answer<K extends string> = Extract<PortReply, Record<K, unknown>>;
type Payload = { kind: "data"; data: string } | { kind: "ack"; ack: number } | { kind: "fin" | "close" };

interface Pending {
  target: Target;
  settle(reply: PortReply | null): void;
}

export class DevelopmentPorts {
  private readonly pending = new Map<string, Pending>();
  private readonly streams = new Set<PageStream>();

  constructor(private readonly send: Send) {}

  async list(target: Target): Promise<DevelopmentServer[]> {
    return (await this.offers(target)).map(({ port, process }) => ({ port, ...(process ? { process } : {}) }));
  }

  async stop(target: Target, server: DevelopmentServer): Promise<void> {
    const offer = await this.offer(target, server);
    await this.ask(target, { op: "port_stop", thread: target.threadId, listener: offer.listener, expiresAt: offer.expiresAt }, "stopped")
      // The machine refuses when it can't tell which processes would end.
      .catch(err => Promise.reject(err.code === "unavailable" ? developmentPortError("stop_failed") : err));
  }

  /** Reads the start page once. Nothing of it runs. */
  async page(target: Target, server: DevelopmentServer): Promise<DevelopmentServerPage> {
    let path = "/";
    for (let redirects = 0; ; redirects++) {
      const offer = await this.offer(target, server);
      const { stream } = await this.ask(target, {
        op: "port_open", thread: target.threadId, listener: offer.listener, expiresAt: offer.expiresAt,
      }, "stream");
      const { location, ...page } = readResponse(await this.fetch(target, stream, server.port, path));
      if (location === undefined) return { ...page, path };
      const next = localPath(location, server.port, path);
      if (!next || redirects === MAX_REDIRECTS) throw developmentPortError("redirect");
      path = next;
    }
  }

  receive({ sender, body }: { sender: string; body: PortBody }): void {
    if (body.op === "port_stream") {
      for (const stream of this.streams) if (stream.matches(sender, body)) stream.receive(body);
      return;
    }
    if (body.op !== "port_reply") return;
    const pending = this.pending.get(body.replyTo);
    if (pending?.target.machineId === sender && pending.target.threadId === body.thread) pending.settle(body);
  }

  /** The relay could not hand a message over. */
  undelivered(id: string): void {
    this.pending.get(id)?.settle(null);
    for (const stream of this.streams) if (stream.sent.has(id)) stream.end("unavailable");
  }

  disconnected(): void {
    for (const pending of this.pending.values()) pending.settle(null);
    for (const stream of this.streams) stream.end("unavailable");
  }

  private async offers(target: Target): Promise<DiscoveredPort[]> {
    return (await this.ask(target, { op: "ports_list", thread: target.threadId, details: true }, "listeners")).listeners;
  }

  /** A current offer of the same process on the same port. */
  private async offer(target: Target, { port, process }: DevelopmentServer): Promise<DiscoveredPort> {
    for (let attempt = 0; ; attempt++) {
      const asked = Date.now();
      const offer = (await this.offers(target)).find(o => o.port === port && o.process?.pid === process?.pid);
      if (!offer) throw developmentPortError("stale");
      const left = offer.expiresAt - asked;
      // The machine hands an offer out again until it expires. The clocks may differ, so this waits only once.
      if (left >= FRESH_MS || attempt > 0) return offer;
      await new Promise(resolve => setTimeout(resolve, Math.min(FRESH_MS, Math.max(0, left)) + 100));
    }
  }

  private ask<K extends "listeners" | "stream" | "stopped">(target: Target, request: PortRequest, answer: K): Promise<Answer<K>> {
    return new Promise((resolve, reject) => {
      const id = directId();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(developmentPortError("timeout"));
      }, PORT_REQUEST_MS);
      const settle = (reply: PortReply | null) => {
        this.pending.delete(id);
        clearTimeout(timer);
        if (reply && answer in reply) resolve(reply as Answer<K>);
        else reject(developmentPortError(!reply ? "disconnected" : "error" in reply ? reply.error : "unavailable"));
      };
      this.pending.set(id, { target, settle });
      if (!this.send(target.machineId, id, request)) settle(null);
    });
  }

  private fetch(target: Target, lease: PortLease, port: number, path: string): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const stream = new PageStream(target, lease, this.send, (error, bytes) => {
        this.streams.delete(stream);
        if (error) reject(developmentPortError(error));
        else resolve(bytes!);
      });
      this.streams.add(stream);
      stream.request(`GET ${path} HTTP/1.0\r\nHost: localhost:${port}\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n`);
    });
  }
}

/** One request over one stream. Each side waits for the receipt of a frame before it sends the next. */
class PageStream {
  readonly sent = new Set<string>();
  private seq = 0;
  private next = 0;
  private acked = false;
  private ended = false;
  private closed = false;
  private readonly chunks: Uint8Array[] = [];
  private length = 0;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly target: Target,
    private readonly lease: PortLease,
    private readonly send: Send,
    private readonly finish: (error?: string, bytes?: Uint8Array) => void,
  ) {
    this.timer = setTimeout(() => this.end("timeout", true), PAGE_TIMEOUT_MS);
  }

  request(text: string): void {
    this.emit({ kind: "data", data: b64u(new TextEncoder().encode(text)) });
  }

  matches(sender: string, frame: PortFrame): boolean {
    return sender === this.target.machineId && frame.thread === this.target.threadId &&
      frame.stream === this.lease.id && frame.listener === this.lease.listener;
  }

  receive(frame: PortFrame): void {
    if (this.closed || frame.seq < this.next) return;
    if (frame.seq !== this.next++) return this.end("unavailable", true);
    if (frame.kind === "close") return this.end("unavailable");
    if (frame.kind === "ack") {
      if (this.acked || frame.ack !== 0) return this.end("unavailable", true);
      this.acked = true;
      this.emit({ kind: "fin" });
    } else if (this.ended) {
      return this.end("unavailable", true);
    } else if (frame.kind === "data") {
      const bytes = fromB64u(frame.data);
      this.length += bytes.length;
      if (this.length > MAX_PAGE_BYTES) return this.end("too_large", true);
      this.chunks.push(bytes);
      this.emit({ kind: "ack", ack: frame.seq });
    } else {
      this.ended = true;
    }
    if (this.acked && this.ended) this.end();
  }

  end(error?: string, notify = false): void {
    if (this.closed) return;
    if (notify) this.emit({ kind: "close" });
    this.closed = true;
    clearTimeout(this.timer);
    if (error) return this.finish(error);
    const bytes = new Uint8Array(this.length);
    let at = 0;
    for (const chunk of this.chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    this.finish(undefined, bytes);
  }

  private emit(payload: Payload): void {
    const id = directId();
    this.sent.add(id);
    // A late notice of a lost frame cannot be about an old one.
    if (this.sent.size > 8) this.sent.delete(this.sent.values().next().value!);
    const { id: stream, listener } = this.lease;
    const frame: PortFrame = { op: "port_stream", thread: this.target.threadId, listener, stream, seq: this.seq++, ...payload };
    if (!this.send(this.target.machineId, id, frame)) this.end("unavailable");
  }
}

function readResponse(bytes: Uint8Array): Omit<DevelopmentServerPage, "path"> & { location?: string } {
  const unsupported = () => developmentPortError("unsupported_response");
  let response: string;
  try {
    response = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw unsupported();
  }
  const boundary = response.indexOf("\r\n\r\n");
  if (boundary < 0 || boundary > MAX_HEAD_BYTES) throw unsupported();
  const [line = "", ...lines] = response.slice(0, boundary).split("\r\n");
  const status = Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(line)?.[1]);
  const headers = new Map(lines.map(text => {
    const colon = text.indexOf(":");
    return [text.slice(0, colon).toLowerCase(), text.slice(colon + 1).trim()] as const;
  }));
  const location = headers.get("location");
  if (status >= 300 && status < 400 && location) return { status, html: false, text: "", location };
  const type = (headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const encoding = headers.get("content-encoding") ?? "identity";
  const text = response.slice(boundary + 4);
  if (!status || headers.has("transfer-encoding") || encoding !== "identity" || text.includes("\0") ||
      !(type.startsWith("text/") || /^application\/(?:[\w.-]+\+)?(?:json|xml)$/.test(type))) throw unsupported();
  return { status, html: type === "text/html", text };
}

/** Where a redirect leads on the same server, or null when it leads elsewhere. */
function localPath(location: string, port: number, from: string): string | null {
  try {
    const url = new URL(location, `http://localhost:${port}${from}`);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.port === (port === 80 ? "" : String(port));
    return local && url.protocol === "http:" ? url.pathname + url.search : null;
  } catch {
    return null;
  }
}
