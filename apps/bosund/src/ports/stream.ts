// Bun.connect has no cancellation for an in-flight connect or fixed-size reads.
import { Socket } from "node:net";
import { b64u, fromB64u, MAX_PORT_FRAME_BYTES, PORT_IDLE_MS, type PortFrame } from "@bosun/protocol";
import type { Listener } from "./system.ts";

type Payload =
  { kind: "data"; data: string } | { kind: "ack"; ack: number } | { kind: "fin" | "close" };

export class PortStream {
  readonly socket = new Socket({
    allowHalfOpen: true,
    onread: {
      buffer: new Uint8Array(MAX_PORT_FRAME_BYTES),
      callback: (length, buffer) => this.readFromSocket(buffer.subarray(0, length)),
    },
  });
  private sendSeq = 0;
  private receiveSeq = 0;
  private credit: number | undefined;
  private receiving = false;
  private localFin = false;
  private active = false;
  private sentFin = false;
  private receivedFin = false;
  private nativeClosed = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly lifetime: ReturnType<typeof setTimeout>;
  private readonly recent = new Set<string>();

  constructor(
    readonly target: Listener,
    readonly client: string,
    readonly thread: string,
    readonly listener: string,
    readonly id: string,
    readonly expiresAt: number,
    private readonly now: () => number,
    private readonly authorized: () => boolean,
    private readonly send: (body: PortFrame) => string | undefined,
    private readonly dispose: () => void,
  ) {
    // Keep native reads paused until the listener's connected peer has been verified.
    this.socket.pause();
    this.socket.on("error", () => this.close());
    this.socket.once("close", hadError => {
      if (hadError || !this.localFin || !this.receivedFin) return this.close();
      // TCP may close while the client still owes credit for the last data frame.
      this.nativeClosed = true;
      this.finish();
    });
    this.lifetime = setTimeout(() => this.close(), Math.max(0, expiresAt - now()));
    this.lifetime.unref();
    this.progress();
  }

  get started(): boolean { return this.active && !this.closed; }

  connect(deadline: number): Promise<boolean> {
    return new Promise(resolve => {
      const end = (ok: boolean) => {
        clearTimeout(timer);
        this.socket.off("close", failed);
        this.socket.off("connect", connected);
        resolve(ok);
      };
      const failed = () => end(false);
      const connected = () => end(true);
      const timer = setTimeout(() => this.close(), Math.max(0, deadline - this.now()));
      this.socket.once("close", failed);
      this.socket.once("connect", connected);
      try {
        this.socket.connect({ host: this.target.address, port: this.target.port });
      } catch {
        this.close();
      }
    });
  }

  start(replyId: string): void {
    if (this.closed) return;
    this.active = true;
    this.progress();
    this.remember(replyId);
    this.socket.once("end", () => {
      this.localFin = true;
      this.continueReading();
    });
    this.continueReading();
  }

  private readFromSocket(bytes: Uint8Array): boolean {
    if (!this.usable()) return false;
    if (!this.active || this.credit !== undefined || this.sentFin) {
      this.close();
      return false;
    }
    this.credit = this.sendSeq;
    this.progress();
    this.emit({ kind: "data", data: b64u(bytes) });
    // The onread buffer is reused. Pause native reads while this frame awaits its ACK.
    return !this.closed && this.credit === undefined;
  }

  private continueReading(): void {
    if (!this.usable() || this.credit !== undefined || this.sentFin) return;
    if (!this.localFin) {
      this.socket.resume();
      return;
    }
    this.sentFin = true;
    this.emit({ kind: "fin" });
    this.finish();
  }

  private finish(): void {
    if (this.nativeClosed && this.sentFin && this.receivedFin && this.credit === undefined) this.close(false);
  }

  receive(frame: PortFrame): void {
    if (!this.active || !this.usable() || frame.seq < this.receiveSeq) return;
    if (frame.seq !== this.receiveSeq++) return this.close();
    switch (frame.kind) {
      case "data":
        if (this.receivedFin || this.receiving) return this.close();
        this.receiving = true;
        this.socket.write(fromB64u(frame.data), error => {
          if (error || !this.usable()) return this.close();
          this.receiving = false;
          this.progress();
          this.emit({ kind: "ack", ack: frame.seq });
        });
        return;
      case "ack":
        if (frame.ack !== this.credit) return this.close();
        this.credit = undefined;
        this.progress();
        this.continueReading();
        return;
      case "fin":
        if (this.receivedFin || this.receiving) return this.close();
        this.receivedFin = true;
        this.socket.end();
        return;
      case "close":
        this.close(false);
    }
  }

  transportFailed(id: string): void {
    if (this.recent.has(id)) this.close(false);
  }

  private usable(): boolean {
    if (!this.closed && this.now() < this.expiresAt && this.authorized()) return true;
    this.close(false);
    return false;
  }

  private remember(id: string): void {
    this.recent.add(id);
    if (this.recent.size > 8) this.recent.delete(this.recent.values().next().value!);
  }

  private emit(payload: Payload): void {
    const id = this.send({
      op: "port_stream", thread: this.thread, stream: this.id, listener: this.listener,
      seq: this.sendSeq++, ...payload,
    });
    if (id) this.remember(id);
    else this.close(false);
  }

  private progress(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), Math.max(0, Math.min(PORT_IDLE_MS, this.expiresAt - this.now())));
    this.timer.unref();
  }

  close(notify = true): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.lifetime);
    this.socket.destroy();
    this.dispose();
    if (notify && this.active && this.authorized()) this.emit({ kind: "close" });
  }
}
