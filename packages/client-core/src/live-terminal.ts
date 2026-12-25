import {
  b64u, fromB64u, isTerminalEnvelopeId, ProtocolError, TERMINAL_FRAME_BYTES, TERMINAL_FRAME_MS,
  terminalEnvelopeId, terminalHandle, type TerminalBinding, type TerminalBody, type TerminalRequest,
} from "@bosun/protocol";
import type {
  TerminalErrorCode, TerminalExit, TerminalHandle, TerminalLinkState, TerminalOpenRequest, TerminalTransport, Unsubscribe,
} from "./terminal.ts";
import { createTerminalRateLimiter, DEFAULT_TERMINAL_LIMITS, type TerminalRateLimiter } from "./terminal.ts";

export type TerminalTarget = Pick<TerminalBinding, "thread" | "machine" | "project" | "epoch" | "instance">;
type OfflineCause = "identity" | "relay" | "presence" | "inventory" | "direct_route";
export type TerminalRouteState = "current" | "syncing" | "identity_busy" | "stale" | { offline: OfflineCause };
type Opened = { id: string; sender: string; body: TerminalBody };
type Wire = {
  log?(line: string): void;
  resolve(request: TerminalOpenRequest): TerminalTarget | undefined;
  current(target: TerminalTarget): TerminalRouteState;
  send(to: string, id: string, body: TerminalRequest, admitted?: () => void): boolean;
  cancel?(to: string, ids: ReadonlySet<string>): void;
  open(message: unknown): Promise<Opened>;
};

type LossReason = "relay_session_lost" | "route_changed" | "offline" | "open_timeout" | "sync_timeout" |
  "relay_refused" | "replay_gap" | "writer_rejected" | "binding_stale";

type Events = {
  output: [Uint8Array, number];
  gap: [number, number];
  exit: [TerminalExit];
  state: [TerminalLinkState];
  error: [TerminalErrorCode];
  inputLost: [];
  inputGateChange: [boolean];
};

function channel<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>();
  return {
    on(callback: (...args: T) => void): Unsubscribe {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    emit(...args: T) {
      for (const callback of [...listeners]) {
        try { callback(...args); } catch { /* Renderer callbacks cannot interrupt relay sync. */ }
      }
    },
  };
}

const validSize = (cols: number, rows: number) =>
  Number.isInteger(cols) && cols >= 1 && cols <= 500 && Number.isInteger(rows) && rows >= 1 && rows <= 500;
const validOffset = (offset: number) => Number.isSafeInteger(offset) && offset >= 0;
const CLOSE_WINDOW_MS = 5 * 60_000;
const ATTACHMENT_PROBE_MS = 5_000;
const CLOSE_RETRY_MS = 250;
const QUEUE_RETRY_MS = 25;
const INPUT_BUFFER_BYTES = 256 * 1024;
const INTERRUPT = 0x03;
// One frame lifetime at the writer's output rate, including its initial burst.
const PAUSED_OUTPUT_FRAMES = 720;
const PAUSED_OUTPUT_BYTES = 4 * 1024 * 1024;
// Leave room for arrival jitter and other terminal controls within the writer's ingress limits.
const SEND_LIMITS = {
  ...DEFAULT_TERMINAL_LIMITS, framesPerSecond: 48, frameBurst: 32,
  inputBytesPerSecond: 48 * 1024, inputByteBurst: 32 * 1024,
};

type Schedule = (callback: () => void, delay: number) => Unsubscribe;
const scheduleTimeout: Schedule = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
};

type Write =
  | { op: "terminal_input"; data: string }
  | { op: "terminal_resize"; cols: number; rows: number }
  | { op: "terminal_close" };

/** Keep keyboard events whole. Split long pastes on a code point boundary,
 * including complete CSI and SS3 sequences (such as the paste delimiters). */
function frameEnd(bytes: Uint8Array, start: number): number {
  const limit = Math.min(start + TERMINAL_FRAME_BYTES, bytes.length);
  if (limit === bytes.length) return limit;
  let end = limit;
  while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
  const escape = bytes.lastIndexOf(0x1b, end - 1);
  if (escape > start && bytes[escape + 1] === 0x5b) {
    let final = escape + 2;
    while (final < bytes.length && bytes[final]! >= 0x20 && bytes[final]! < 0x40) final++;
    if (final >= end && final < bytes.length && bytes[final]! >= 0x40 && bytes[final]! <= 0x7e) end = escape;
  } else if (escape === end - 1 || (escape === end - 2 && bytes[escape + 1] === 0x4f)) {
    end = escape;
  }
  return end > start ? end : limit;
}

/** One transport per verified live connection. The map contains only routing state and deadlines. */
export class LiveTerminalTransport implements TerminalTransport {
  private readonly active = new Map<string, LiveTerminal>();
  private readonly rate = new Map<string, TerminalRateLimiter>();
  private stopped = false;

  constructor(private readonly wire: Wire, private readonly now: () => number = Date.now,
    private readonly probeMs = ATTACHMENT_PROBE_MS, private readonly schedule = scheduleTimeout) {}

  open(request: TerminalOpenRequest): TerminalHandle {
    const target = this.stopped ? undefined : this.wire.resolve(request);
    if (!target || !validSize(request.cols, request.rows)) throw new ProtocolError("unavailable", "Terminal unavailable");
    const terminal = terminalHandle();
    let rate = this.rate.get(target.machine);
    if (!rate) this.rate.set(target.machine, rate = createTerminalRateLimiter(SEND_LIMITS, this.now));
    const handle = new LiveTerminal({ ...target, terminal }, request, this.wire, this.now, this.probeMs, rate, this.schedule, (listen) => {
      if (listen && !this.stopped) this.active.set(terminal, handle);
      else this.active.delete(terminal);
    });
    this.active.set(terminal, handle);
    queueMicrotask(() => { if (this.active.get(terminal) === handle) handle.start(); });
    return handle;
  }

  async receive(raw: unknown): Promise<void> {
    const cmd = (raw as { cmd?: { id?: unknown; from?: string } } | null)?.cmd;
    if (!isTerminalEnvelopeId(cmd?.id) ||
        ![...this.active.values()].some(handle => handle.machine === cmd?.from)) return;
    let opened: Opened;
    try { opened = await this.wire.open(raw); }
    catch (error) {
      if (error instanceof ProtocolError && (error.code === "list_behind" || error.code === "fork")) throw error;
      return;
    }
    this.active.get(opened.body.terminal)?.receive(opened);
  }

  unavailable(id: string): void {
    if (!isTerminalEnvelopeId(id)) return;
    for (const handle of this.active.values()) handle.unavailable(id);
  }

  recheck(loseOffline = false): void {
    for (const handle of [...this.active.values()]) handle.recheck(loseOffline);
  }

  routeChanged(machine: string): void {
    for (const handle of this.active.values()) if (handle.machine === machine) handle.routeChanged();
  }

  disconnect(): void {
    for (const handle of [...this.active.values()]) handle.disconnect();
  }

  stop(): void {
    this.stopped = true;
    for (const handle of [...this.active.values()]) handle.detach();
    this.rate.clear();
  }
}

class LiveTerminal implements TerminalHandle {
  private readonly events = {
    output: channel<Events["output"]>(), gap: channel<Events["gap"]>(), exit: channel<Events["exit"]>(),
    state: channel<Events["state"]>(), error: channel<Events["error"]>(), inputLost: channel<Events["inputLost"]>(),
    inputGateChange: channel<Events["inputGateChange"]>(),
  };
  readonly onOutput = this.events.output.on;
  readonly onGap = this.events.gap.on;
  readonly onExit = this.events.exit.on;
  readonly onState = this.events.state.on;
  readonly onError = this.events.error.on;
  readonly onInputLost = this.events.inputLost.on;
  readonly onInputGateChange = this.events.inputGateChange.on;
  readonly buffersInput = true;
  private created = false;
  private pending: { id: string; kind: "create" | "attach" | "probe"; after: number; expires: number; timeout: Unsubscribe } | undefined;
  private attachment: string | undefined;
  private previousAttachment: string | undefined;
  private seq = 0;
  private cursor = 0;
  private replayStart = 0;
  private closing: Unsubscribe | undefined;
  private retry: Unsubscribe | undefined;
  private readonly sent = new Map<string, number>();
  private buffered: { bytes: Uint8Array; size: number }[] = [];
  private bufferedBytes = 0;
  private resizeNext: { cols: number; rows: number } | undefined;
  private resizingLast = false;
  private inflight: { id: string; input: boolean; interrupt: boolean } | undefined;
  private admittedInputUntil = 0;
  private acceptedInput = false;
  private inputGated = false;
  private interruptPending = false;
  private pumpTimer: Unsubscribe | undefined;
  private syncTimer: Unsubscribe | undefined;
  private syncDeadline: number | undefined;
  private pausedOutput: { opened: Opened; receivedAt: number }[] = [];
  private pausedOutputBytes = 0;
  private pausedAttachment: string | undefined;
  private probeDue = false;
  private closeSent = false;

  constructor(
    private readonly binding: TerminalBinding,
    private readonly size: { cols: number; rows: number },
    private readonly wire: Wire,
    private readonly now: () => number,
    private readonly probeMs: number,
    private readonly rate: TerminalRateLimiter,
    private readonly schedule: Schedule,
    private readonly listen: (listen: boolean) => void,
  ) {}

  get machine(): string { return this.binding.machine; }

  start(): void {
    if (!this.created && !this.pending) this.attach(0);
  }

  attach(after: number): void {
    this.openAttachment(after, false);
  }

  private openAttachment(after: number, probe: boolean): void {
    if (!validOffset(after) || this.pending?.after === after) return;
    this.resetLink(probe && this.attachment ? "probe" : "detach");
    this.listen(true);
    const availability = this.wire.current(this.binding);
    if (availability === "stale") return this.fail("stale");
    if (typeof availability === "object") return this.disconnect("offline", availability.offline);
    const id = terminalEnvelopeId();
    const expires = this.now() + TERMINAL_FRAME_MS;
    const kind = probe ? "probe" : this.created ? "attach" : "create";
    this.pending = { id, kind, after, expires, timeout: this.schedule(() => this.disconnect("open_timeout"), TERMINAL_FRAME_MS) };
    if (!this.closing) this.events.state.emit(probe ? "probing" : "attaching");
    if (this.pending?.id !== id) return;
    const fields = this.created ? { after } : { cols: this.size.cols, rows: this.size.rows };
    const sendOpen = () => {
      if (this.pending?.id !== id) return;
      const availability = this.wire.current(this.binding);
      if (availability === "stale") return this.fail("stale");
      if (typeof availability === "object") return this.disconnect("offline", availability.offline);
      if (availability === "current" && this.send(id, { ...this.binding, op: "terminal_open", ...fields, expiresAt: expires })) {
        // An unacknowledged create may have reached the writer. Only attach from now on.
        this.created = true;
      } else {
        this.pumpTimer = this.schedule(sendOpen, QUEUE_RETRY_MS);
      }
    };
    sendOpen();
  }

  detach(mode: "detach" | "loss" = "detach"): void {
    this.resetLink(mode);
    this.closing?.();
    this.closing = undefined;
    this.listen(false);
  }

  close(): void {
    if (this.closing) return;
    if (!this.created) return this.detach();
    this.closing = this.schedule(() => this.detach(), CLOSE_WINDOW_MS);
    this.buffered = [];
    this.bufferedBytes = 0;
    this.interruptPending = false;
    this.resizeNext = undefined;
    this.listen(true);
    if (this.attachment) this.pump();
    else if (!this.pending) this.attach(this.cursor);
  }

  disconnect(cause: LossReason = "relay_session_lost", offline?: OfflineCause): void {
    this.logLoss(cause, undefined, offline);
    this.resetLink("loss");
    if (this.closing) {
      if (this.wire.current(this.binding) === "current") this.scheduleAttach(CLOSE_RETRY_MS);
      return;
    }
    this.listen(false);
    this.events.state.emit("lost");
  }

  routeChanged(): void {
    this.logLoss("route_changed");
    this.resetLink("loss");
    if (this.created && this.wire.current(this.binding) === "current") this.scheduleAttach(0);
    else this.disconnect();
  }

  recheck(loseOffline: boolean): void {
    const availability = this.wire.current(this.binding);
    if (availability === "stale") return this.fail("stale");
    if (typeof availability === "object" && loseOffline) return this.disconnect("offline", availability.offline);
    if ((availability === "current" || availability === "syncing") && this.syncTimer) {
      if (this.syncDeadline !== undefined && this.now() >= this.syncDeadline) return this.disconnect("sync_timeout");
      this.syncTimer();
      this.syncTimer = undefined;
      this.flushPausedOutput();
      this.pump();
    }
    if (availability === "current" && this.closing && !this.pending && !this.attachment && !this.retry) {
      this.scheduleAttach(CLOSE_RETRY_MS);
    }
  }

  input(bytes: Uint8Array): boolean {
    if (this.closing || (!this.attachment && this.pending?.kind !== "probe") || bytes.length === 0) return false;
    if (this.inputGated) {
      if (!this.attachment || bytes.length !== 1 || bytes[0] !== INTERRUPT ||
          this.interruptPending || this.inflight?.interrupt) return false;
      this.interruptPending = true;
      this.pump();
      return true;
    }
    if (bytes.length > INPUT_BUFFER_BYTES - this.bufferedBytes) {
      if (this.acceptedInput) {
        this.buffered = [];
        this.bufferedBytes = 0;
        this.setInputGate(true);
      }
      return false;
    }
    this.acceptedInput = true;
    this.bufferedBytes += bytes.length;
    for (let start = 0; start < bytes.length;) {
      const end = frameEnd(bytes, start);
      let tail = this.buffered.at(-1);
      if (!tail || tail.size + end - start > TERMINAL_FRAME_BYTES) {
        tail = { bytes: new Uint8Array(TERMINAL_FRAME_BYTES), size: 0 };
        this.buffered.push(tail);
      }
      tail.bytes.set(bytes.subarray(start, end), tail.size);
      tail.size += end - start;
      start = end;
    }
    this.pump();
    return true;
  }

  resize(cols: number, rows: number): void {
    if (this.closing || !validSize(cols, rows) || (!this.attachment && this.pending?.kind !== "probe")) return;
    this.resizeNext = { cols, rows };
    this.pump();
  }

  private pump(): void {
    if (this.pumpTimer || this.syncTimer || !this.attachment || this.inflight || this.closeSent) return;
    const interrupt = !this.closing && this.interruptPending;
    const head = this.buffered[0];
    const resize = this.resizeNext && (!head || !this.resizingLast) ? this.resizeNext : undefined;
    const probe = !this.closing && !interrupt && this.probeDue;
    const size = interrupt ? 1 : probe || this.closing || resize ? 0 : head?.size;
    if (size === undefined) {
      this.syncDeadline = undefined;
      return;
    }
    const availability = this.wire.current(this.binding);
    if (availability === "stale") return this.fail("stale");
    if (typeof availability === "object") return this.disconnect("offline", availability.offline);
    if (availability === "syncing" || availability === "identity_busy") return this.waitForReadiness();
    this.syncDeadline = undefined;
    if (probe) return this.openAttachment(this.cursor, true);
    const retry = (delay: number) => {
      this.pumpTimer = this.schedule(() => { this.pumpTimer = undefined; this.pump(); }, delay);
    };
    if (!this.rate.tryTake(1, size)) return retry(this.rate.waitMs(1, size));
    const fields: Write = this.closing ? { op: "terminal_close" }
      : interrupt ? { op: "terminal_input", data: b64u(Uint8Array.of(INTERRUPT)) }
        : resize ? { op: "terminal_resize", ...resize }
          : { op: "terminal_input", data: b64u(head!.bytes.subarray(0, size)) };
    if (!this.write(fields, interrupt)) {
      if (this.attachment) retry(QUEUE_RETRY_MS);
      return;
    }
    if (this.closing) {
      this.closeSent = true;
      this.scheduleAttach(TERMINAL_FRAME_MS);
    } else if (interrupt) {
      this.interruptPending = false;
    } else if (resize) {
      this.resizeNext = undefined;
      this.resizingLast = true;
    } else {
      this.buffered.shift();
      this.bufferedBytes -= size;
      this.resizingLast = false;
    }
  }

  private scheduleAttach(delay: number, probe = false): void {
    this.retry?.();
    this.retry = this.schedule(() => {
      this.retry = undefined;
      if (probe && this.attachment) {
        this.probeDue = true;
        this.pump();
      } else {
        this.openAttachment(this.cursor, probe);
      }
    }, delay);
  }

  private write(fields: Write, interrupt: boolean): boolean {
    if (!this.attachment) return false;
    const now = this.now();
    for (const [id, expiresAt] of this.sent) {
      if (expiresAt > now) break;
      this.sent.delete(id);
    }
    const id = terminalEnvelopeId();
    const expiresAt = now + TERMINAL_FRAME_MS;
    const input = fields.op === "terminal_input";
    const sent = this.send(id, { ...this.binding, ...fields, attachment: this.attachment, seq: this.seq, expiresAt }, () => {
      if (this.inflight?.id !== id) return;
      if (input) this.admittedInputUntil = expiresAt;
      this.inflight = undefined;
      if (interrupt) {
        this.acceptedInput = false;
        this.setInputGate(false);
      }
      this.pump();
    });
    if (sent) {
      this.inflight = { id, input, interrupt };
      this.seq++;
      this.sent.set(id, expiresAt);
    }
    return sent;
  }

  private send(id: string, body: TerminalRequest, admitted?: () => void): boolean {
    try { return this.wire.send(this.machine, id, body, admitted); }
    catch { return false; }
  }

  private waitForReadiness(): void {
    if (this.syncTimer) return;
    const at = this.now();
    this.syncDeadline ??= at + TERMINAL_FRAME_MS;
    if (at >= this.syncDeadline) return this.disconnect("sync_timeout");
    this.syncTimer = this.schedule(() => {
      this.syncTimer = undefined;
      const availability = this.wire.current(this.binding);
      if (availability === "stale") return this.fail("stale");
      if (typeof availability === "object") return this.disconnect("offline", availability.offline);
      if (this.syncDeadline !== undefined && this.now() >= this.syncDeadline) return this.disconnect("sync_timeout");
      if (availability === "identity_busy") return this.waitForReadiness();
      this.flushPausedOutput();
      this.pump();
    }, Math.min(QUEUE_RETRY_MS, this.syncDeadline - at));
  }

  private flushPausedOutput(): void {
    const paused = this.pausedOutput;
    this.pausedOutput = [];
    this.pausedOutputBytes = 0;
    this.pausedAttachment = undefined;
    for (const { opened, receivedAt } of paused) this.receive(opened, receivedAt);
  }

  receive(opened: Opened, receivedAt = this.now()): void {
    const { sender, body } = opened;
    const { thread, machine, project, epoch, terminal, instance } = this.binding;
    if (sender !== machine || body.thread !== thread || body.machine !== machine || body.project !== project ||
        body.epoch !== epoch || body.terminal !== terminal || body.instance !== instance ||
        (body.op !== "terminal_output" && body.op !== "terminal_exit")) return;
    const availability = this.wire.current(this.binding);
    if (availability === "stale") return this.fail("stale");
    if (typeof availability === "object") return;
    if (availability === "identity_busy") {
      if ("replyTo" in body) {
        const pending = this.pending;
        if (!pending || body.replyTo !== pending.id || pending.expires <= receivedAt) return;
        if ("error" in body && (body.error === "stale" || body.error === "denied")) return this.fail(body.error, "writer_rejected");
        if ("attachment" in body && pending.after <= body.end && body.attachment !== this.previousAttachment) {
          this.pausedAttachment = body.attachment;
          // A verified reply arrived in time. The identity-pause deadline now
          // bounds how long it can wait to be applied.
          pending.timeout();
        }
      } else if (body.attachment !== this.attachment && body.attachment !== this.pausedAttachment) return;
      const bytes = "data" in body ? body.data.length : 0;
      if (this.pausedOutput.length >= PAUSED_OUTPUT_FRAMES || this.pausedOutputBytes + bytes > PAUSED_OUTPUT_BYTES) {
        return this.disconnect("replay_gap");
      }
      this.pausedOutput.push({ opened, receivedAt });
      this.pausedOutputBytes += bytes;
      return this.waitForReadiness();
    }
    if (this.pausedOutput.length) {
      if (this.syncDeadline !== undefined && this.now() >= this.syncDeadline) return this.disconnect("sync_timeout");
      this.flushPausedOutput();
      return this.receive(opened, receivedAt);
    }
    if ("replyTo" in body) {
      const pending = this.pending;
      if (!pending || body.replyTo !== pending.id || pending.expires <= receivedAt) return;
      if ("error" in body) {
        if (this.closing && (body.error === "busy" || body.error === "unavailable")) return this.disconnect("writer_rejected");
        return this.fail(body.error, "writer_rejected");
      }
      if (pending.after > body.end || body.attachment === this.previousAttachment) return;
      this.resetLink("probe");
      this.attachment = this.previousAttachment = body.attachment;
      this.cursor = pending.after;
      this.replayStart = body.start;
      if (this.closing) {
        this.pump();
      } else {
        // A writer-side backpressure rejection can silently retire the attachment.
        // Probe an idle link using the existing replay cursor. Never resend input.
        this.scheduleAttach(this.probeMs, true);
        this.events.state.emit("live");
        this.pump();
      }
      return;
    }
    if (!this.attachment || body.attachment !== this.attachment) return;
    if (body.op === "terminal_exit") {
      if (this.closing) return this.detach();
      if (body.end > this.cursor || this.cursor < this.replayStart) return this.disconnect("replay_gap");
      if (body.end < this.cursor) return;
      this.detach();
      this.events.exit.emit({ code: body.code, signal: body.signal, reason: body.reason });
    } else if ("data" in body) {
      if (this.closing) return;
      const bytes = fromB64u(body.data);
      const end = body.offset + bytes.length;
      if (!validOffset(end) || end <= this.cursor) return;
      if (body.offset > this.cursor || this.cursor < this.replayStart) return this.disconnect("replay_gap");
      const offset = this.cursor;
      this.cursor = end;
      this.scheduleAttach(this.probeMs, true);
      this.events.output.emit(bytes.subarray(offset - body.offset), offset);
    } else {
      if (this.closing) return;
      if (body.gapTo <= this.cursor) return;
      if (body.gapFrom > this.cursor || body.gapTo < this.replayStart) return this.disconnect("replay_gap");
      const from = this.cursor;
      this.cursor = body.gapTo;
      this.scheduleAttach(this.probeMs, true);
      this.events.gap.emit(from, body.gapTo);
    }
  }

  unavailable(id: string): void {
    if (id === this.pending?.id || (this.sent.get(id) ?? 0) > this.now()) {
      this.disconnect("relay_refused");
    }
  }

  private logLoss(cause: LossReason, error?: TerminalErrorCode, offline?: OfflineCause): void {
    const pending = this.pending;
    if (!pending && !this.attachment && !error && !offline) return;
    const open = pending ? ` kind=${pending.kind}` : "";
    this.wire.log?.(`terminal link lost cause=${cause}${offline ? ` offline=${offline}` : ""}${open}${error ? ` error=${error}` : ""}`);
  }

  private fail(code: TerminalErrorCode, cause: "writer_rejected" | "binding_stale" = "binding_stale"): void {
    this.logLoss(cause, code);
    this.detach("loss");
    this.events.error.emit(code);
  }

  private setInputGate(gated: boolean): void {
    if (this.inputGated === gated) return;
    this.inputGated = gated;
    this.events.inputGateChange.emit(gated);
  }

  private resetLink(mode: "detach" | "probe" | "loss"): void {
    const keepBuffered = mode === "probe";
    const ids = new Set(this.sent.keys());
    if (this.pending) ids.add(this.pending.id);
    if (this.inflight) ids.add(this.inflight.id);
    // A healthy detach cancels only bytes still waiting for admission. Recent
    // admitted bytes remain uncertain if the link then actually fails.
    const uncertain = mode === "loss" && this.admittedInputUntil > this.now();
    const inputLost = !keepBuffered && (this.bufferedBytes > 0 || this.inflight?.input || uncertain);
    if (!keepBuffered) {
      this.buffered = [];
      this.bufferedBytes = 0;
      this.resizeNext = undefined;
      if (mode === "loss") this.admittedInputUntil = 0;
    }
    this.retry?.();
    this.retry = undefined;
    this.pending?.timeout?.();
    this.pumpTimer?.();
    this.pumpTimer = undefined;
    this.syncTimer?.();
    this.syncTimer = undefined;
    this.syncDeadline = undefined;
    this.pausedOutput = [];
    this.pausedOutputBytes = 0;
    this.pausedAttachment = undefined;
    this.pending = undefined;
    this.attachment = undefined;
    this.seq = 0;
    this.probeDue = false;
    this.closeSent = false;
    this.inflight = undefined;
    this.interruptPending = false;
    this.resizingLast = false;
    this.sent.clear();
    this.wire.cancel?.(this.machine, ids);
    if (inputLost && !this.closing) {
      this.setInputGate(true);
      this.events.inputLost.emit();
    }
  }
}
