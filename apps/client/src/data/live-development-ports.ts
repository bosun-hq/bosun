// Signed development-port operations for the currently selected thread.
import {
  b64u, directId, fromB64u, PORT_REQUEST_MS, PORT_STREAM_MS, ProtocolError,
  type PortBody, type PortFrame, type PortLease, type PortPreviewLease, type PortReply, type PortRequest,
} from "@bosun/protocol";
import { InteractivePreviewStream } from "./interactive-preview-stream";
import { PREVIEW_LIMITS, PREVIEW_REQUEST_HEADERS, previewAuthority, type InteractivePreviewPlatform, type InteractivePreviewPort, type ListenerConnection } from "./preview-bridge";
import type { DevelopmentPorts, DevelopmentPortTarget, DiscoveredListener, VerifiedServerSnapshot } from "./server-discovery";

type Target = DevelopmentPortTarget;
type Opened = { sender: string; body: PortBody };
type InvalidPreview = { thread: string; replyTo: string; listener: string; id: string };
type Wire = {
  current(target: Target): boolean;
  send(target: Target, id: string, body: PortBody): boolean;
  open(raw: unknown, invalidFrame: (sender: string, body: Record<string, unknown>) => void,
    invalidPreview: (sender: string, lease: InvalidPreview) => void): Promise<Opened>;
  previews?(target: Target): boolean;
};

type PublishSnapshot = (snapshot: VerifiedServerSnapshot | undefined) => void;

type Selection = {
  target: Target;
  subscribers: Set<PublishSnapshot>;
  snapshot?: VerifiedServerSnapshot | undefined;
  timer?: ReturnType<typeof setTimeout>;
  refresh?: symbol;
};
type Pending = {
  request: PortRequest;
  deadline: number;
  finish: (reply?: PortReply, error?: string) => void;
};
type VerifiedLease = PortPreviewLease & { hostFamily: "ipv4" | "ipv6" };
type PreviewStart = {
  id: string;
  target: Target;
  listener: string;
  started: number;
};
type PreviewLease = {
  selected: Selection;
  lease: VerifiedLease;
  port: number;
  end: (reason: string) => void;
  timer: ReturnType<typeof setTimeout>;
  abort: AbortController;
  slots: number;
  waiting: Array<() => void>;
  streams: Set<InteractivePreviewStream>;
};
const BUSY_RETRY_MS = 120;
const MAX_ABANDONED_PREVIEW_STARTS = 256;

const MAX_PREVIEW_BYTES = 128 * 1024;
const REFRESH_MS = 3_000;
const failure = (code: string) => new ProtocolError(code, "Development server operation unavailable");

export class LiveDevelopmentPorts implements DevelopmentPorts {
  private selected: Selection | undefined;
  private readonly pending = new Map<string, Pending>();
  private stream: HttpSnapshot | undefined;
  private activePreview: PreviewLease | undefined;
  private previewStart: PreviewStart | undefined;
  private readonly abandonedPreviewStarts = new Map<string, PreviewStart & { timer: ReturnType<typeof setTimeout> }>();
  readonly interactive?: InteractivePreviewPort;

  constructor(private readonly wire: Wire, private readonly now: () => number = Date.now, platform?: InteractivePreviewPlatform) {
    if (platform) this.interactive = {
      host: platform.host,
      supports: target => platform.renderer?.enforcesPreviewBoundary === true && this.supportsPreview(target),
      available: () => platform.renderer?.enforcesPreviewBoundary === true ? platform.renderer.available() : Promise.resolve(false),
      connect: async (target, listener, onEnd) => {
        if (platform.renderer?.enforcesPreviewBoundary !== true || !this.supportsPreview(target) ||
            !await platform.renderer.available()) throw failure("snapshot_required");
        return this.startPreview(target, listener, onEnd);
      },
    };
  }

  watch(target: Target, publish: PublishSnapshot): () => void {
    let selected = this.selected;
    if (selected?.target.threadId === target.threadId && selected.target.machineId === target.machineId) {
      selected.subscribers.add(publish);
      publish(this.current(selected) ? selected.snapshot : undefined);
    } else {
      this.clearSelection(true);
      selected = this.selected = { target, subscribers: new Set([publish]) };
      void this.refresh(selected);
    }
    return () => {
      if (this.selected !== selected) return;
      selected.subscribers.delete(publish);
      if (!selected.subscribers.size) this.clearSelection(true);
    };
  }

  private publish(selected: Selection, snapshot: VerifiedServerSnapshot | undefined): void {
    selected.snapshot = snapshot;
    for (const publish of selected.subscribers) {
      try { publish(snapshot); } catch { /* Subscribers are independent. */ }
    }
  }

  private async refresh(selected: Selection): Promise<void> {
    if (this.selected !== selected) return;
    const refresh = selected.refresh = Symbol();
    clearTimeout(selected.timer);
    delete selected.timer;
    // A stop can preempt a list that the writer was already preparing.
    for (const pending of this.pending.values()) {
      if (pending.request.op === "ports_list") pending.finish(undefined, "stale");
    }
    let snapshot: VerifiedServerSnapshot | undefined;
    try {
      const started = this.now();
      const reply = await this.request(selected, { op: "ports_list", thread: selected.target.threadId });
      if ("listeners" in reply) {
        // Bound local freshness independently of the writer's absolute offer timestamps.
        snapshot = { ...selected.target, expiresAt: started + PORT_REQUEST_MS, listeners: reply.listeners };
      }
    } catch { /* A future discovery uses a fresh request ID. */ }
    if (this.selected !== selected || selected.refresh !== refresh) return;
    this.publish(selected, this.current(selected) ? snapshot : undefined);
    if (this.selected === selected && selected.refresh === refresh) {
      selected.timer = setTimeout(() => void this.refresh(selected), REFRESH_MS);
    }
  }

  async stop(target: Target, listener: DiscoveredListener): Promise<void> {
    const selected = this.requireOffer(target, listener);
    if ([...this.pending.values()].some(({ request }) => request.op === "port_stop")) throw failure("busy");
    const reply = await this.request(selected, { op: "port_stop", thread: target.threadId,
      listener: listener.listener, expiresAt: listener.expiresAt });
    if (!("stopped" in reply)) throw failure("unavailable");
    if (this.selected === selected) {
      // Stop acknowledges signalling, so the next verified list determines what remains.
      this.publish(selected, undefined);
      void this.refresh(selected);
    }
  }

  async preview(target: Target, listener: DiscoveredListener): Promise<string> {
    const selected = this.requireOffer(target, listener);
    if (this.stream || [...this.pending.values()].some(({ request }) => request.op === "port_open")) throw failure("busy");
    const reply = await this.request(selected, { op: "port_open", thread: target.threadId,
      listener: listener.listener, expiresAt: listener.expiresAt });
    if (!("stream" in reply) || !this.current(selected)) throw failure("unavailable");
    const { stream } = reply;
    return new Promise<string>((resolve, reject) => {
      const snapshot = this.stream = new HttpSnapshot(
        target, stream, this.now, body => this.current(selected) ? this.send(target, body) : undefined,
        (error, text) => {
          if (this.stream === snapshot) this.stream = undefined;
          if (error) reject(failure(error));
          else resolve(text ?? "");
        },
      );
      snapshot.start(listener.port);
    });
  }

  private supportsPreview(target: Target): boolean {
    const selected = this.selected;
    return !!selected && this.current(selected) && !!this.wire.previews?.(target) &&
      selected.target.threadId === target.threadId && selected.target.machineId === target.machineId &&
      (selected.snapshot?.expiresAt ?? 0) > this.now();
  }

  private async startPreview(target: Target, listener: DiscoveredListener, onEnd: (reason: string) => void): Promise<ListenerConnection> {
    const selected = this.requireOffer(target, listener);
    if (!this.wire.previews?.(target)) throw failure("snapshot_required");
    if (this.activePreview || this.previewStart || this.abandonedPreviewStarts.size >= MAX_ABANDONED_PREVIEW_STARTS) throw failure("busy");
    const starting = this.previewStart = { id: directId(), target: selected.target, listener: listener.listener, started: this.now() };
    try {
      const reply = await this.request(selected, { op: "port_preview_start", thread: target.threadId,
        listener: listener.listener, expiresAt: listener.expiresAt }, starting.id);
      if (!("preview" in reply)) throw failure("unavailable");
      const lease = reply.preview;
      if (!this.current(selected) || this.previewStart !== starting) {
        this.disposeAbandonedPreview(target.machineId, target.threadId, starting.id, lease);
        throw failure("unavailable");
      }
      if ((lease.hostFamily !== "ipv4" && lease.hostFamily !== "ipv6") || lease.expiresAt <= this.now() ||
          lease.expiresAt > starting.started + PORT_STREAM_MS + PORT_REQUEST_MS) {
        this.closeLease(selected, lease.id);
        throw failure("snapshot_required");
      }
      const preview: PreviewLease = {
        selected, lease: { ...lease, hostFamily: lease.hostFamily }, port: listener.port, end: onEnd, abort: new AbortController(),
        timer: setTimeout(() => this.endPreview(preview, "expired"), lease.expiresAt - this.now()),
        slots: 0, waiting: [], streams: new Set(),
      };
      this.activePreview = preview;
      return {
        hostFamily: preview.lease.hostFamily,
        exchange: (request, options) => this.exchange(preview, request, options),
        close: () => this.endPreview(preview, "closed", true, false),
      };
    } finally {
      if (this.previewStart === starting) this.previewStart = undefined;
    }
  }

  private abandonPreviewStart(start: PreviewStart): void {
    // The start deadline bounds writer admission. An issued lease can live for ten minutes after admission.
    const remaining = start.started + PORT_REQUEST_MS + PORT_STREAM_MS - this.now();
    const timer = setTimeout(() => this.forgetAbandonedPreview(start.id), remaining);
    this.abandonedPreviewStarts.set(start.id, { ...start, timer });
  }

  private forgetAbandonedPreview(id: string): void {
    const start = this.abandonedPreviewStarts.get(id);
    if (start) {
      clearTimeout(start.timer);
      this.abandonedPreviewStarts.delete(id);
    }
  }

  private disposeAbandonedPreview(sender: string, thread: string, replyTo: string, lease: { id: string; listener: string }): boolean {
    const start = this.abandonedPreviewStarts.get(replyTo);
    if (!start || start.target.machineId !== sender || start.target.threadId !== thread || start.listener !== lease.listener) return false;
    this.forgetAbandonedPreview(replyTo);
    if (this.wire.current(start.target) && !(this.activePreview?.lease.id === lease.id &&
        this.activePreview.selected.target.machineId === sender)) {
      this.send(start.target, { op: "port_preview_close", thread, preview: lease.id, expiresAt: this.now() + PORT_REQUEST_MS });
    }
    return true;
  }

  private closeLease(selected: Selection, id: string): void {
    if (!this.current(selected)) return;
    void this.request(selected, { op: "port_preview_close", thread: selected.target.threadId,
      preview: id, expiresAt: this.now() + PORT_REQUEST_MS }).catch(() => {});
  }

  private rejectPreviewStart(selected: Selection, replyTo: string, lease: Pick<PortPreviewLease, "id" | "listener">): void {
    const pending = this.pending.get(replyTo);
    if (pending?.request.op !== "port_preview_start" || pending.request.listener !== lease.listener) return;
    // Clear the start before closing so deselection cannot track it as abandoned.
    if (this.previewStart?.id === replyTo) this.previewStart = undefined;
    pending.finish(undefined, pending.deadline <= this.now() ? "timeout" : "snapshot_required");
    this.closeLease(selected, lease.id);
  }

  private endPreview(preview: PreviewLease, reason: string, notify = true, ended = true): void {
    if (this.activePreview !== preview) return;
    this.activePreview = undefined;
    clearTimeout(preview.timer);
    for (const stream of preview.streams) stream.close(reason, notify);
    preview.abort.abort();
    if (notify) this.closeLease(preview.selected, preview.lease.id);
    if (ended) {
      try { preview.end(reason); } catch { /* The peer lease is already closed. */ }
    }
  }

  private previewCurrent(preview: PreviewLease): boolean {
    return this.activePreview === preview && this.current(preview.selected) &&
      !!this.wire.previews?.(preview.selected.target) && this.now() < preview.lease.expiresAt;
  }

  private async takeSlot(preview: PreviewLease, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw failure("aborted");
    if (preview.slots < PREVIEW_LIMITS.concurrent) {
      preview.slots++;
      return;
    }
    if (preview.waiting.length >= PREVIEW_LIMITS.queued) throw failure("busy");
    await new Promise<void>((resolve, reject) => {
      const wake = () => { signal.removeEventListener("abort", abort); resolve(); };
      const abort = () => {
        const index = preview.waiting.indexOf(wake);
        if (index >= 0) preview.waiting.splice(index, 1);
        reject(failure("aborted"));
      };
      preview.waiting.push(wake);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private exchange(preview: PreviewLease, request: Uint8Array,
    { maxBytes, signal }: { maxBytes: number; signal: AbortSignal }): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PREVIEW_LIMITS.responseBytes ||
        !request.length || request.length > PREVIEW_LIMITS.responseHead) return Promise.reject(failure("too_large"));
    if (!this.previewCurrent(preview)) return Promise.reject(failure("stale"));
    const captured = request.slice();
    if (!safePreviewRequest(captured, previewAuthority(preview.lease.hostFamily, preview.port))) return Promise.reject(failure("denied"));
    const abortSignal = AbortSignal.any([signal, preview.abort.signal]);
    return abortable(abortSignal, this.readExchange(preview, captured, maxBytes, abortSignal));
  }

  private async readExchange(preview: PreviewLease, request: Uint8Array, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
    await this.takeSlot(preview, signal);
    try {
      const target = preview.selected.target;
      let lease: PortLease;
      for (;;) {
        if (signal.aborted) throw failure("aborted");
        if (!this.previewCurrent(preview)) throw failure("stale");
        try {
          const reply = await this.request(preview.selected, { op: "port_preview_connect", thread: target.threadId,
            preview: preview.lease.id, expiresAt: Math.min(this.now() + PORT_REQUEST_MS, preview.lease.expiresAt) });
          if (!("stream" in reply)) throw failure("unavailable");
          lease = reply.stream;
          break;
        } catch (error) {
          if (!(error instanceof ProtocolError)) throw error;
          if (error.code !== "busy") {
            if (error.code === "stale" || error.code === "denied") this.endPreview(preview, error.code);
            throw error;
          }
          const remaining = preview.lease.expiresAt - this.now();
          if (remaining <= 0) throw failure("stale");
          await retryDelay(Math.min(remaining, BUSY_RETRY_MS), signal);
        }
      }
      const bound = { ...lease, expiresAt: Math.min(lease.expiresAt, preview.lease.expiresAt) };
      return await new Promise<Uint8Array>((resolve, reject) => {
        const stream = new InteractivePreviewStream(target, bound, request, maxBytes, signal, this.now,
          frame => this.current(preview.selected) ? this.send(target, frame) : undefined,
          (error, bytes) => {
            preview.streams.delete(stream);
            if (error) reject(error);
            else resolve(bytes!);
          });
        preview.streams.add(stream);
        stream.start();
      });
    } finally {
      const next = preview.waiting.shift();
      if (next) next();
      else preview.slots--;
    }
  }

  async receive(raw: unknown): Promise<void> {
    const selected = this.selected;
    const envelope = raw as { cmd?: { from?: unknown } };
    const from = envelope?.cmd?.from;
    const selectedSender = selected && this.current(selected) && from === selected.target.machineId;
    if (!selectedSender && ![...this.abandonedPreviewStarts.values()].some(start =>
      start.target.machineId === from && this.wire.current(start.target))) return;

    let invalidStream: HttpSnapshot | InteractivePreviewStream | undefined;
    let badHint: (InvalidPreview & { sender: string }) | undefined;
    let opened: Opened;
    try {
      opened = await this.wire.open(raw, (sender, frame) => {
        if (!selectedSender || sender !== selected.target.machineId) return;
        if (this.stream?.matches(frame)) invalidStream = this.stream;
        else invalidStream = [...this.activePreview?.streams ?? []].find(stream => stream.matches(frame));
      }, (sender, lease) => {
        badHint = { ...lease, sender };
      });
    } catch (error) {
      // The identity verifier releases its signing lock when authentication settles.
      if (invalidStream && selectedSender && this.current(selected)) invalidStream.close("invalid");
      if (badHint && !this.disposeAbandonedPreview(badHint.sender, badHint.thread, badHint.replyTo, badHint) &&
          selectedSender && this.current(selected) && badHint.sender === selected.target.machineId &&
          badHint.thread === selected.target.threadId) {
        this.rejectPreviewStart(selected, badHint.replyTo, badHint);
      }
      // An authenticated checkpoint can require list sync. Unverifiable traffic has no effect.
      if (error instanceof ProtocolError && (error.code === "list_behind" || error.code === "fork")) throw error;
      return;
    }
    const { sender, body } = opened;
    if (body.op === "port_reply" && "preview" in body &&
        this.disposeAbandonedPreview(sender, body.thread, body.replyTo, body.preview)) return;
    if (!selectedSender || !this.current(selected) || sender !== selected.target.machineId || body.thread !== selected.target.threadId) return;
    if (body.op === "port_stream") {
      if (this.stream?.matches(body)) this.stream.receive(body);
      else [...this.activePreview?.streams ?? []].find(stream => stream.matches(body))?.receive(body);
    } else if (body.op === "port_reply") {
      const pending = this.pending.get(body.replyTo);
      if (!pending) return;
      if (pending.deadline <= this.now()) {
        if ("preview" in body) this.rejectPreviewStart(selected, body.replyTo, body.preview);
        return;
      }
      const request = pending.request;
      if ("error" in body) pending.finish(undefined, body.error);
      else if ((request.op === "ports_list" && "listeners" in body) ||
          (request.op === "port_stop" && "stopped" in body) ||
          (request.op === "port_preview_start" && "preview" in body && body.preview.listener === request.listener) ||
          (request.op === "port_preview_close" && "closed" in body) ||
          (request.op === "port_preview_connect" && "stream" in body &&
            this.activePreview?.lease.id === request.preview && body.stream.listener === this.activePreview.lease.listener &&
            body.stream.expiresAt > this.now()) ||
          (request.op === "port_open" && "stream" in body && body.stream.listener === request.listener &&
            body.stream.expiresAt > this.now())) {
        pending.finish(body);
      }
    }
  }

  unavailable(id: string): void {
    this.pending.get(id)?.finish(undefined, "unavailable");
    this.stream?.unavailable(id);
    for (const stream of this.activePreview?.streams ?? []) stream.unavailable(id);
  }

  recheck(): void {
    const selected = this.selected;
    if (!selected) return;
    if (this.activePreview && !this.previewCurrent(this.activePreview)) this.endPreview(this.activePreview, "unavailable");
    if (!this.current(selected)) {
      // Connection and selection can already be visible while the writer grant is replaying.
      this.clearActivity(selected);
    } else if (!selected.snapshot && ![...this.pending.values()].some(({ request }) => request.op === "ports_list")) {
      void this.refresh(selected);
    }
  }

  routeChanged(machine: string): void {
    for (const [id, start] of this.abandonedPreviewStarts) {
      if (start.target.machineId === machine) this.forgetAbandonedPreview(id);
    }
    const selected = this.selected;
    if (!selected || selected.target.machineId !== machine) return;
    selected.refresh = Symbol();
    this.clearActivity(selected, false);
    this.recheck();
  }

  disconnect(): void {
    for (const id of this.abandonedPreviewStarts.keys()) this.forgetAbandonedPreview(id);
    this.clearSelection(false);
  }

  private clearSelection(retainStart: boolean): void {
    const selected = this.selected;
    if (!selected) return;
    if (retainStart && this.previewStart && this.current(selected)) this.abandonPreviewStart(this.previewStart);
    this.clearActivity(selected);
    if (this.selected === selected) this.selected = undefined;
    clearTimeout(selected.timer);
  }

  private clearActivity(selected: Selection, notify = true): void {
    this.stream?.close("unavailable", notify);
    if (this.activePreview) this.endPreview(this.activePreview, "unavailable", notify);
    this.previewStart = undefined;
    for (const pending of this.pending.values()) pending.finish(undefined, "unavailable");
    if (selected.snapshot) {
      this.publish(selected, undefined);
    }
  }

  private current(selected: Selection): boolean {
    return this.selected === selected && this.wire.current(selected.target);
  }

  private requireOffer(target: Target, listener: DiscoveredListener): Selection {
    const selected = this.selected;
    const snapshot = selected?.snapshot;
    if (!selected || !snapshot || !this.current(selected) ||
        target.threadId !== snapshot.threadId || target.machineId !== snapshot.machineId ||
        snapshot.expiresAt <= this.now() || listener.expiresAt <= this.now() ||
        !snapshot.listeners.some(row => row.listener === listener.listener && row.port === listener.port && row.expiresAt === listener.expiresAt)) {
      throw failure("stale");
    }
    return selected;
  }

  private request(selected: Selection, request: PortRequest, id = directId()): Promise<PortReply> {
    if (!this.current(selected)) return Promise.reject(failure("unavailable"));
    const localDeadline = this.now() + PORT_REQUEST_MS;
    const deadline = request.op === "ports_list" ? localDeadline : Math.min(localDeadline, request.expiresAt);
    return new Promise((resolve, reject) => {
      const finish: Pending["finish"] = (reply, error) => {
        this.pending.delete(id);
        clearTimeout(timer);
        if (reply) resolve(reply);
        else reject(failure(error ?? "unavailable"));
      };
      const timer = setTimeout(() => {
        const starting = this.previewStart;
        if (starting?.id === id) {
          this.previewStart = undefined;
          if (this.current(selected)) this.abandonPreviewStart(starting);
        }
        finish(undefined, "timeout");
      }, Math.max(0, deadline - this.now()));
      this.pending.set(id, { request, deadline, finish });
      if (!this.send(selected.target, request, id)) finish(undefined, "unavailable");
    });
  }

  private send(target: Target, body: PortBody, id = directId()): string | undefined {
    try { return this.wire.send(target, id, body) ? id : undefined; }
    catch { return undefined; }
  }
}

function safePreviewRequest(bytes: Uint8Array, authority: string): boolean {
  let request: string;
  try { request = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return false; }
  const end = request.indexOf("\r\n\r\n");
  if (end < 0 || end + 4 !== request.length || /[^ -~\t\r\n]/.test(request)) return false;
  const [line, ...headers] = request.slice(0, end).split("\r\n");
  const target = /^(?:GET|HEAD) (\/[^ ]*) HTTP\/1\.0$/.exec(line ?? "")?.[1];
  if (!target || target.length > PREVIEW_LIMITS.requestTarget || line!.length > PREVIEW_LIMITS.requestLine ||
      target.startsWith("//") || /[^!-~]|[\\#]/.test(target) || /%00/i.test(target)) return false;
  if (target.split("?", 1)[0]!.split("/").some(segment => /^(\.|%2e){1,2}$/i.test(segment))) return false;
  if (headers.length > PREVIEW_LIMITS.responseFields) return false;
  const seen = new Set<string>();
  for (const header of headers) {
    const field = /^([a-z-]+): ([^\r\n]*)$/i.exec(header);
    if (!field) return false;
    const name = field[1]!.toLowerCase();
    const value = field[2];
    if (seen.has(name)) return false;
    seen.add(name);
    switch (name) {
      case "host": if (value !== authority) return false; break;
      case "connection": if (value !== "close") return false; break;
      case "accept-encoding": if (value !== "identity") return false; break;
      default: if (!PREVIEW_REQUEST_HEADERS.includes(name)) return false;
    }
  }
  return seen.has("host") && seen.has("connection") && seen.has("accept-encoding");
}

function abortable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(failure("aborted"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(failure("aborted")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

type FramePayload =
  | { kind: "data"; data: string }
  | { kind: "ack"; ack: number }
  | { kind: "fin" | "close" };

/** One fixed HTTP request over one §5.8 stream. The response is inert text. */
class HttpSnapshot {
  private seq = 0;
  private next = 0;
  private requestAck = false;
  private receivedFin = false;
  private readonly buffer = new Uint8Array(MAX_PREVIEW_BYTES);
  private length = 0;
  private closed = false;
  private readonly sent = new Set<string>();
  private readonly deadline: number;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly target: Target,
    private readonly lease: PortLease,
    private readonly now: () => number,
    private readonly send: (frame: PortFrame) => string | undefined,
    private readonly finish: (error?: string, text?: string) => void,
  ) {
    const started = now();
    this.deadline = Math.min(started + PORT_REQUEST_MS, lease.expiresAt);
    this.timer = setTimeout(() => this.close("timeout"), this.deadline - started);
  }

  start(port: number): void {
    const request = `GET / HTTP/1.0\r\nHost: localhost:${port}\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n`;
    this.emit({ kind: "data", data: b64u(new TextEncoder().encode(request)) });
  }

  matches(frame: { thread?: unknown; stream?: unknown; listener?: unknown }): boolean {
    return frame.thread === this.target.threadId && frame.stream === this.lease.id && frame.listener === this.lease.listener;
  }

  unavailable(id: string): void {
    if (this.sent.has(id)) this.close("unavailable", false);
  }

  receive(frame: PortFrame): void {
    if (this.closed || frame.seq < this.next) return;
    if (this.now() >= this.deadline) return this.close("timeout");
    if (frame.seq !== this.next++) return this.close("invalid");
    switch (frame.kind) {
      case "ack":
        if (frame.ack !== 0 || this.requestAck) return this.close("invalid");
        this.requestAck = true;
        this.emit({ kind: "fin" });
        break;
      case "data": {
        if (this.receivedFin) return this.close("invalid");
        const bytes = fromB64u(frame.data);
        if (this.length + bytes.length > this.buffer.length) return this.close("too_large");
        this.buffer.set(bytes, this.length);
        this.length += bytes.length;
        this.emit({ kind: "ack", ack: frame.seq });
        break;
      }
      case "fin":
        if (this.receivedFin) return this.close("invalid");
        this.receivedFin = true;
        break;
      case "close":
        return this.close("unavailable", false);
    }
    if (this.requestAck && this.receivedFin && !this.closed) {
      let text: string;
      try { text = httpText(this.buffer.subarray(0, this.length)); }
      catch { return this.close("unsupported_response"); }
      this.close(undefined, false, text);
    }
  }

  close(error?: string, notify = true, text?: string): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.buffer.fill(0);
    if (notify) this.emit({ kind: "close" });
    this.finish(error, text);
  }

  private emit(payload: FramePayload): void {
    const id = this.send({ op: "port_stream", thread: this.target.threadId, listener: this.lease.listener,
      stream: this.lease.id, seq: this.seq++, ...payload });
    if (id) {
      this.sent.add(id);
      // Late backpressure notices cannot keep an unbounded history.
      if (this.sent.size > 8) this.sent.delete(this.sent.values().next().value!);
    } else {
      this.close("unavailable", false);
    }
  }
}

function httpText(bytes: Uint8Array): string {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // The response is bounded before decoding. Refuse binary and unsupported HTTP framing.
  const response = decoder.decode(bytes);
  const boundary = response.indexOf("\r\n\r\n");
  if (boundary < 0 || boundary > 8192 || response.includes("\0")) throw failure("unsupported_response");
  const [status, ...lines] = response.slice(0, boundary).split("\r\n");
  if (!status || !/^HTTP\/1\.[01] [245]\d\d(?: |$)/.test(status)) throw failure("unsupported_response");
  const headers = new Map<string, string>();
  for (const line of lines) {
    const field = /^([a-z0-9-]+):\s*(.*)$/i.exec(line);
    if (!field) throw failure("unsupported_response");
    const key = field[1]!.toLowerCase();
    if (headers.has(key) && ["content-type", "content-length", "content-encoding", "transfer-encoding"].includes(key)) {
      throw failure("unsupported_response");
    }
    headers.set(key, field[2]!.trim().toLowerCase());
  }
  const type = headers.get("content-type")?.split(";", 1)[0] ?? "";
  const encoding = headers.get("content-encoding");
  if (headers.has("transfer-encoding") || (encoding && encoding !== "identity") ||
      !(type.startsWith("text/") || type === "application/json" || type === "application/xml")) {
    throw failure("unsupported_response");
  }
  const body = response.slice(boundary + 4);
  const length = headers.get("content-length");
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) !== new TextEncoder().encode(body).length)) {
    throw failure("unsupported_response");
  }
  return `${status}\n\n${body}`;
}
