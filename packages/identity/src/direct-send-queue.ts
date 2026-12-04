import { MAX_DIRECT_BYTES } from "@bosun/protocol";
import { isDeviceId } from "./ids.ts";

type Entry = {
  id: string;
  text: string;
  bytes: number;
  deadline: number;
  waiting: boolean;
  cancelled?: boolean;
  admitted?: () => void;
  timer?: ReturnType<typeof setTimeout>;
};

const maxPeerFrames = 32;
const maxPeerBytes = 64 * 1024;
const maxTotalBytes = 1024 * 1024;
const retryWindowMs = 5000;
const encoder = new TextEncoder();

export function directReconnectDelay(attempt: number, minimumMs = 0): number {
  return minimumMs + Math.floor(Math.random() * (Math.min(30_000, 250 * 2 ** Math.min(attempt, 7)) + 1));
}

/** Share an outbound byte cap across a session's relay and private routes. */
export class DirectQueueBudget {
  private bytes = 0;

  reserve(bytes: number): boolean {
    if (this.bytes + bytes > maxTotalBytes) return false;
    this.bytes += bytes;
    return true;
  }

  release(bytes: number): void { this.bytes -= bytes; }
}

/** Queues exact sealed bytes. A head is resent only after an explicit pre-admission refusal. */
export class DirectSendQueue {
  private readonly peers = new Map<string, { entries: Entry[]; bytes: number }>();
  private readonly pending = new Map<string, string>();
  private readonly budget: DirectQueueBudget;

  constructor(private readonly options: {
    write: (text: string) => boolean;
    onFailure: (id: string) => void;
    ready: () => boolean;
    budget?: DirectQueueBudget;
  }) {
    this.budget = options.budget ?? new DirectQueueBudget();
  }

  send(text: string, expiresAt = Infinity, admitted?: () => void): boolean {
    if (!this.options.ready() || text.length > MAX_DIRECT_BYTES) return false;
    const bytes = encoder.encode(text).length;
    if (bytes > MAX_DIRECT_BYTES) return false;
    let device: string;
    let id: string;
    try {
      const frame = JSON.parse(text);
      if (frame?.t !== "device_direct" || !isDeviceId(frame.cmd?.to) || typeof frame.cmd.id !== "string") return false;
      device = frame.cmd.to;
      id = frame.cmd.id;
    } catch { return false; }
    const queue = this.peers.get(device) ?? { entries: [], bytes: 0 };
    if (this.pending.has(id) || queue.entries.length >= maxPeerFrames || queue.bytes + bytes > maxPeerBytes ||
        expiresAt <= Date.now() || !this.budget.reserve(bytes)) return false;
    const entry: Entry = { id, text, bytes, deadline: Math.min(Date.now() + retryWindowMs, expiresAt), waiting: false,
      ...(admitted && { admitted }) };
    queue.entries.push(entry);
    queue.bytes += bytes;
    this.peers.set(device, queue);
    this.pending.set(id, device);
    if (queue.entries.length === 1) this.attempt(device, entry);
    return true;
  }

  receive(message: Record<string, unknown>): boolean {
    if (message.v !== 0 || typeof message.id !== "string") return false;
    const device = this.pending.get(message.id);
    if (!device) return false;
    const head = this.peers.get(device)?.entries[0];
    if (head?.id !== message.id || !head.waiting) return false;
    const { t, code, retryAfterMs } = message;
    if (t === "forwarded" && Object.keys(message).length === 3) {
      this.finish(device, false);
      if (!head.cancelled) head.admitted?.();
      return true;
    }
    if (t !== "error") return false;
    if (code !== "busy") {
      this.finish(device, !head.cancelled);
      return true;
    }
    if (Object.keys(message).length !== 5 || typeof retryAfterMs !== "number" || !Number.isInteger(retryAfterMs) ||
        retryAfterMs < 100 || retryAfterMs > 5000) return false;
    if (head.cancelled) {
      this.finish(device, false);
      return true;
    }
    clearTimeout(head.timer);
    head.waiting = false;
    const delay = retryAfterMs + Math.floor(Math.random() * 100);
    if (Date.now() + delay >= head.deadline) this.finish(device, true);
    else head.timer = setTimeout(() => this.attempt(device, head), delay);
    return true;
  }

  /** Discard pending writes, preserving the admission order for a frame already on the wire. */
  cancel(ids: ReadonlySet<string>): void {
    const devices = new Set<string>();
    for (const id of ids) {
      const device = this.pending.get(id);
      if (device) devices.add(device);
    }
    for (const device of devices) {
      const queue = this.peers.get(device)!;
      const head = queue.entries[0];
      queue.entries = queue.entries.filter(entry => {
        if (!ids.has(entry.id)) return true;
        if (entry.waiting) {
          // Still await the admission response, but never retry this frame.
          entry.cancelled = true;
          entry.text = "";
          delete entry.admitted;
          return true;
        }
        this.release(queue, entry);
        return false;
      });
      const next = queue.entries[0];
      if (!next) this.peers.delete(device);
      else if (next !== head) this.attempt(device, next);
    }
  }

  dropPeer(device: string): void {
    const queue = this.peers.get(device);
    if (!queue) return;
    this.peers.delete(device);
    this.budget.release(queue.bytes);
    for (const entry of queue.entries) {
      clearTimeout(entry.timer);
      this.pending.delete(entry.id);
    }
    for (const entry of queue.entries) {
      if (!entry.cancelled) this.options.onFailure(entry.id);
    }
  }

  clear(): void {
    for (const device of [...this.peers.keys()]) this.dropPeer(device);
  }

  private attempt(device: string, head: Entry): void {
    if (this.peers.get(device)?.entries[0] !== head) return;
    const remaining = head.deadline - Date.now();
    if (remaining <= 0 || !this.options.ready() || !this.options.write(head.text)) {
      queueMicrotask(() => {
        if (this.peers.get(device)?.entries[0] === head) this.finish(device, true);
      });
      return;
    }
    head.waiting = true;
    head.timer = setTimeout(() => this.finish(device, !head.cancelled), remaining);
  }

  private finish(device: string, failed: boolean): void {
    if (failed) return this.dropPeer(device);
    const queue = this.peers.get(device);
    const head = queue?.entries.shift();
    if (!queue || !head) return;
    this.release(queue, head);
    if (!queue.entries.length) this.peers.delete(device);
    const next = queue.entries[0];
    if (next) this.attempt(device, next);
  }

  private release(queue: { bytes: number }, entry: Entry): void {
    clearTimeout(entry.timer);
    this.pending.delete(entry.id);
    this.budget.release(entry.bytes);
    queue.bytes -= entry.bytes;
  }
}
