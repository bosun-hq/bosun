// One bounded HTTP exchange over a verified §5.8.1 connect reply.
import {
  b64u, fromB64u, MAX_PORT_FRAME_BYTES, PORT_IDLE_MS, PORT_REQUEST_MS, ProtocolError,
  type PortFrame, type PortLease,
} from "@bosun/protocol";
import type { DevelopmentPortTarget } from "./server-discovery";

type Payload =
  | { kind: "data"; data: string }
  | { kind: "ack"; ack: number }
  | { kind: "fin" | "close" };

const failure = (code: string) => new ProtocolError(code, "Development preview exchange unavailable");
const HEAD_MAX = 16 * 1024;

export class InteractivePreviewStream {
  private sentSeq = 0;
  private receivedSeq = 0;
  private waitingForAck: number | undefined;
  private requestOffset = 0;
  private requestFinished = false;
  private closed = false;
  private received = 0;
  private scanned = 0;
  private headDone = false;
  private idle?: ReturnType<typeof setTimeout>;
  private headTimer?: ReturnType<typeof setTimeout>;
  private lifetime?: ReturnType<typeof setTimeout>;
  private readonly response: Uint8Array;
  private readonly ids = new Set<string>();

  constructor(
    private readonly target: DevelopmentPortTarget,
    private readonly lease: PortLease,
    private readonly request: Uint8Array,
    maxBytes: number,
    private readonly signal: AbortSignal,
    private readonly now: () => number,
    private readonly send: (frame: PortFrame) => string | undefined,
    private readonly finish: (error?: ProtocolError, bytes?: Uint8Array) => void,
  ) {
    this.response = new Uint8Array(maxBytes);
  }

  start(): void {
    if (this.signal.aborted) return this.abort();
    this.signal.addEventListener("abort", this.abort, { once: true });
    this.lifetime = setTimeout(() => this.close("stale"), Math.max(0, this.lease.expiresAt - this.now()));
    this.refreshIdle();
    this.pumpRequest();
  }

  private readonly abort = () => { this.close("aborted"); };

  matches(frame: { thread?: unknown; listener?: unknown; stream?: unknown }): boolean {
    return frame.thread === this.target.threadId && frame.listener === this.lease.listener && frame.stream === this.lease.id;
  }

  unavailable(id: string): void {
    if (this.ids.has(id)) this.close("unavailable", false);
  }

  private refreshIdle(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close("timeout"), PORT_IDLE_MS);
  }

  private pumpRequest(): void {
    if (this.closed || this.waitingForAck !== undefined || this.requestFinished) return;
    if (this.requestOffset === this.request.length) {
      this.requestFinished = true;
      if (!this.headDone) this.headTimer = setTimeout(() => this.close("timeout"), PORT_REQUEST_MS);
      this.emit({ kind: "fin" });
      return;
    }
    const chunk = this.request.subarray(this.requestOffset, this.requestOffset + MAX_PORT_FRAME_BYTES);
    this.requestOffset += chunk.length;
    this.waitingForAck = this.sentSeq;
    this.emit({ kind: "data", data: b64u(chunk) });
  }

  receive(frame: PortFrame): void {
    if (this.closed || frame.seq < this.receivedSeq) return;
    if (this.now() >= this.lease.expiresAt) return this.close("stale");
    if (frame.seq !== this.receivedSeq++) return this.close("invalid");
    this.refreshIdle();
    switch (frame.kind) {
      case "ack":
        if (frame.ack !== this.waitingForAck) return this.close("invalid");
        this.waitingForAck = undefined;
        this.pumpRequest();
        return;
      case "data": {
        const chunk = fromB64u(frame.data);
        if (this.received + chunk.length > this.response.length) return this.close("too_large");
        this.response.set(chunk, this.received);
        this.received += chunk.length;
        if (!this.scanHead()) return;
        this.emit({ kind: "ack", ack: frame.seq });
        return;
      }
      case "fin":
        if (!this.requestFinished || !this.headDone) return this.close("unsupported_response");
        this.settle(undefined, false, this.response.slice(0, this.received));
        return;
      case "close":
        this.close("unavailable", false);
    }
  }

  private scanHead(): boolean {
    if (this.headDone) return true;
    for (let i = this.scanned; i + 4 <= this.received && i + 4 <= HEAD_MAX; i++) {
      if (this.response[i] === 13 && this.response[i + 1] === 10 &&
          this.response[i + 2] === 13 && this.response[i + 3] === 10) {
        this.headDone = true;
        clearTimeout(this.headTimer);
        return true;
      }
    }
    if (this.received >= HEAD_MAX) {
      this.close("unsupported_response");
      return false;
    }
    this.scanned = Math.max(0, this.received - 3);
    return true;
  }

  close(code: string, notify = true): void { this.settle(failure(code), notify); }

  private settle(error: ProtocolError | undefined, notify: boolean, bytes?: Uint8Array): void {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener("abort", this.abort);
    clearTimeout(this.idle);
    clearTimeout(this.headTimer);
    clearTimeout(this.lifetime);
    this.response.fill(0);
    if (notify) this.emit({ kind: "close" });
    this.finish(error, bytes);
  }

  private emit(payload: Payload): void {
    const id = this.send({ op: "port_stream", thread: this.target.threadId, listener: this.lease.listener,
      stream: this.lease.id, seq: this.sentSeq++, ...payload });
    if (!id) return this.close("unavailable", false);
    this.ids.add(id);
    if (this.ids.size > 8) this.ids.delete(this.ids.values().next().value!);
  }
}
