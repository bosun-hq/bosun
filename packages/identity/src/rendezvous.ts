import { ProtocolError } from "@bosun/protocol";
import { PAIR_TTL_MS } from "./pair-code.ts";

export const PAIR_MAX_BYTES = 65_536;
export const PAIR_MAX_MESSAGES = 16;

export interface PairLink {
  /** Negotiated pairing protocol version (0 legacy, 1 single-screen preview). */
  readonly proto?: number;
  send(data: Uint8Array): void;
  receive(signal: AbortSignal): Promise<Uint8Array>;
  close(): void;
  /** Local links recheck the authenticated socket before acting on an approval. */
  requireLive?(): void;
}

export interface RendezvousLink extends PairLink {
  readonly expiresAt: number;
  waitForPeer(signal: AbortSignal): Promise<void>;
}

export interface RendezvousOptions {
  proto?: 0 | 1;
}

/** rv is the canonical base64url encoding of the QR or word rendezvous bytes. */
export interface Rendezvous {
  open(rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink>;
  join(rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink>;
}

export function waitForPair<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

/** An ordered bounded mailbox shared by the transports. Already delivered messages survive a peer close. */
export class PairMailbox<T> {
  private readonly queued: T[] = [];
  private waiter: { give(value: T): void; fail(error: Error): void } | undefined;
  private closed: Error | undefined;

  constructor(private readonly capacity = PAIR_MAX_MESSAGES) {}

  push(value: T): void {
    if (this.closed) return;
    if (this.waiter) this.waiter.give(value);
    else if (this.queued.length < this.capacity) this.queued.push(value);
    else this.close(new ProtocolError("pair_limit", "too many pairing messages"));
  }

  read(signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const next = this.queued.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.closed) return Promise.reject(this.closed);
    if (this.waiter) return Promise.reject(new Error("pairing already has a pending read"));
    return new Promise((resolve, reject) => {
      const clear = () => {
        this.waiter = undefined;
        signal.removeEventListener("abort", aborted);
      };
      const aborted = () => { clear(); reject(signal.reason); };
      this.waiter = {
        give: (value) => { clear(); resolve(value); },
        fail: (error) => { clear(); reject(error); },
      };
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  close(error = new ProtocolError("pair_closed", "pairing connection closed")): void {
    this.closed ??= error;
    this.waiter?.fail(this.closed);
  }
}

interface Room {
  expiresAt: number;
  openerProto: number;
  proto: number;
  linked: boolean;
  closed: boolean;
  reuseAfter: number;
  ready: Promise<void>;
  notifyPeer(): void;
  joiner: PairMailbox<Uint8Array>;
  sponsor: PairMailbox<Uint8Array>;
  timer: ReturnType<typeof setTimeout>;
}

/** Test transport with the same single-use, expiry and message limits as pair mode. */
export class MemoryRendezvous implements Rendezvous {
  private readonly rooms = new Map<string, Room>();

  constructor(private readonly now = Date.now, private readonly ttlMs = PAIR_TTL_MS) {}

  async open(rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink> {
    signal.throwIfAborted();
    const now = this.now();
    for (const [id, room] of this.rooms) {
      if (room.reuseAfter <= now) this.rooms.delete(id);
    }
    if (this.rooms.has(rv)) throw new ProtocolError("rv_busy", "rendezvous already used");
    let notifyPeer!: () => void;
    const ready = new Promise<void>(resolve => { notifyPeer = resolve; });
    const openerProto = options?.proto === 1 ? 1 : 0;
    const room: Room = {
      expiresAt: now + this.ttlMs, openerProto, proto: 0, reuseAfter: now + this.ttlMs + 2 * PAIR_TTL_MS,
      linked: false, closed: false, ready, notifyPeer,
      joiner: new PairMailbox(), sponsor: new PairMailbox(),
      timer: setTimeout(() => this.closeRoom(room, new ProtocolError("expired", "pairing code expired")), this.ttlMs),
    };
    // NSH timers are numeric, while Bun's timer can be unreferenced.
    const timer = room.timer as typeof room.timer & { unref?: () => void };
    timer.unref?.();
    this.rooms.set(rv, room);
    return this.link(room, "joiner");
  }

  async join(rv: string, signal: AbortSignal, options?: RendezvousOptions): Promise<RendezvousLink> {
    signal.throwIfAborted();
    const room = this.rooms.get(rv);
    if (!room) throw new ProtocolError("rv_busy", "rendezvous is unavailable");
    if (this.now() >= room.expiresAt) {
      const error = new ProtocolError("expired", "pairing code expired");
      this.closeRoom(room, error);
      throw error;
    }
    if (room.linked || room.closed) throw new ProtocolError("rv_busy", "rendezvous already used");
    const joinerProto = options?.proto === 1 ? 1 : 0;
    room.proto = Math.min(room.openerProto, joinerProto);
    room.linked = true;
    room.notifyPeer();
    return this.link(room, "sponsor");
  }

  private closeRoom(room: Room, error?: ProtocolError): void {
    if (room.closed) return;
    room.closed = true;
    room.reuseAfter = Math.min(this.now(), room.expiresAt) + 2 * PAIR_TTL_MS;
    clearTimeout(room.timer);
    room.joiner.close(error);
    room.sponsor.close(error);
    room.notifyPeer();
  }

  private link(room: Room, role: "joiner" | "sponsor"): RendezvousLink {
    const other = role === "joiner" ? room.sponsor : room.joiner;
    let sent = 0;
    return {
      get proto() { return room.proto; },
      expiresAt: room.expiresAt,
      waitForPeer: async (signal) => {
        await waitForPair(room.ready, signal);
        if (this.now() >= room.expiresAt) throw new ProtocolError("expired", "pairing code expired");
        if (room.closed && !room.linked) throw new ProtocolError("pair_closed", "pairing connection closed");
      },
      send: (data) => {
        if (room.closed || !room.linked) throw new ProtocolError("pair_closed", "pairing connection closed");
        if (data.length > PAIR_MAX_BYTES || ++sent > PAIR_MAX_MESSAGES) {
          const error = new ProtocolError("pair_limit", "pairing message limit exceeded");
          this.closeRoom(room, error);
          throw error;
        }
        other.push(data.slice());
      },
      receive: (signal) => room[role].read(signal),
      close: () => this.closeRoom(room),
    };
  }
}
