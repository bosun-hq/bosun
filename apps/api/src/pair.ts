import { fromB64u } from "@bosun/protocol";
import { InProcessActorHost } from "./actor.ts";
import type { PgStore } from "./pg-store.ts";
import type { Store } from "./store.ts";

const MINUTE = 60_000;
export const PAIR_TTL = 5 * MINUTE;
export const PAIR_BURN = 10 * MINUTE;
export const PAIR_ATTEMPTS = 10;
const MAX_DATA = 64 * 1024;
export const MAX_MESSAGES = 16;
export const MAX_PER_IP = 10;
const MESSAGES_PER_SECOND = 32;

interface Admission {
  by: number;
  allowance: number;
  refilledAt: number;
}

export function validRv(rv: unknown): rv is string {
  if (typeof rv !== "string" || rv.length < 3 || rv.length > 22) return false;
  try {
    const bytes = fromB64u(rv);
    if (bytes.length === 16) return true;
    const words = /^w(0|[1-9]\d{0,6})$/.exec(Buffer.from(bytes).toString("latin1"));
    return !!words && Number(words[1]) < 2 ** 22;
  } catch { return false; }
}

function validData(data: unknown): boolean {
  if (typeof data !== "string" || data.length > Math.ceil(MAX_DATA * 4 / 3)) return false;
  try { return fromB64u(data).length <= MAX_DATA; } catch { return false; }
}

type PairMessage = { rv: string; t: "pair_open" | "pair_join" | "pair_msg" | "pair_close"; proto: number; valid: boolean };

/** Checks a pair message on its own. Returns the rejection code if no room could accept it. */
export function parsePairMessage(message: Record<string, unknown>, raw: string): PairMessage | "pair_only" | "invalid" {
  const { rv, t } = message;
  if (t !== "pair_open" && t !== "pair_join" && t !== "pair_msg" && t !== "pair_close") return "pair_only";
  const hasProto = (t === "pair_open" || t === "pair_join") && Object.hasOwn(message, "proto");
  const keys = t === "pair_msg"
    ? ["v", "t", "rv", "data"]
    : hasProto ? ["v", "t", "rv", "proto"] : ["v", "t", "rv"];
  if (!validRv(rv) || Object.keys(message).length !== keys.length || !Object.keys(message).every(key => keys.includes(key))) return "invalid";
  if (hasProto && message.proto !== 1) return "invalid";
  // Bad data is reported only after the room was found.
  return { rv, t, proto: hasProto ? 1 : 0, valid: t !== "pair_msg" || (validData(message.data) && JSON.stringify(message) === raw) };
}

/** Limits on the pair sockets of this process. */
export class PairAdmissions<Socket extends { data: { ip: string } }> {
  private readonly admissions = new Map<Socket, Admission>();
  private readonly byIp = new Map<string, number>();

  constructor(private readonly maxConnections: number, private readonly timeoutMs: number) {}

  has(socket: Socket): boolean { return this.admissions.has(socket); }

  expired(socket: Socket): boolean { return performance.now() >= (this.admissions.get(socket)?.by ?? 0); }

  admit(socket: Socket): boolean {
    const count = this.byIp.get(socket.data.ip) ?? 0;
    if (count >= MAX_PER_IP || this.admissions.size >= this.maxConnections) return false;
    const at = performance.now();
    this.admissions.set(socket, { by: at + this.timeoutMs, allowance: MESSAGES_PER_SECOND, refilledAt: at });
    this.byIp.set(socket.data.ip, count + 1);
    return true;
  }

  takeMessage(socket: Socket): boolean {
    const admission = this.admissions.get(socket);
    if (!admission) return false;
    const at = performance.now();
    admission.allowance = Math.min(MESSAGES_PER_SECOND,
      admission.allowance + (at - admission.refilledAt) * MESSAGES_PER_SECOND / 1000);
    admission.refilledAt = at;
    if (admission.allowance < 1) return false;
    admission.allowance--;
    return true;
  }

  remove(socket: Socket): void {
    if (!this.admissions.delete(socket)) return;
    const { ip } = socket.data;
    const remaining = this.byIp.get(ip)! - 1;
    if (remaining) this.byIp.set(ip, remaining);
    else this.byIp.delete(ip);
  }
}

export interface PairHost<Socket> {
  announcementStatus(rv: string, expiresAt: number): Promise<"expired" | "rv_busy" | undefined> | "expired" | "rv_busy" | undefined;
  admit(socket: Socket): boolean;
  takeMessage(socket: Socket): boolean;
  message(socket: Socket, message: Record<string, unknown>, raw: string): Promise<void>;
  disconnect(socket: Socket): void;
  expire(socket: Socket): boolean;
  prune(at: number): Promise<void>;
}

export interface PairHooks<Socket> {
  send(socket: Socket, message: unknown): void;
  forward(socket: Socket, raw: string): void;
  close(socket: Socket, code: number, reason: string): void;
  /** Can run on both replicas of a room. */
  ended?(rv: string): void;
}

interface Rendezvous<Socket> {
  rv: string;
  expiresAt: number;
  openerProto: number;
  opener: Socket;
  joiner?: Socket;
  openedMessages: number;
  joinedMessages: number;
}

/** Pair traffic is opaque and kept only for the lifetime of a rendezvous. */
export class Pairings<Socket extends { data: { ip: string } }> implements PairHost<Socket> {
  private readonly admissions: PairAdmissions<Socket>;
  private readonly entries = new Map<string, Rendezvous<Socket>>();
  private readonly sockets = new Map<Socket, Rendezvous<Socket>>();
  private readonly attempts = new Map<string, number[]>();

  private readonly actors = new InProcessActorHost();

  constructor(
    private readonly store: Store | PgStore,
    private readonly now: () => number,
    maxConnections: number,
    admissionTimeoutMs: number,
    private readonly send: (socket: Socket, message: unknown) => void,
    private readonly forward: (socket: Socket, raw: string) => void,
    private readonly close: (socket: Socket, code: number, reason: string) => void,
    private readonly onRoomEnd?: (rv: string) => void,
  ) {
    this.admissions = new PairAdmissions(maxConnections, admissionTimeoutMs);
  }

  announcementStatus(rv: string, expiresAt: number): "expired" | "rv_busy" | undefined {
    const room = this.entries.get(rv);
    if (!room || expiresAt <= this.now() || expiresAt > room.expiresAt) return "expired";
    if (room.joiner) return "rv_busy";
  }

  admit(socket: Socket): boolean { return this.admissions.admit(socket); }

  takeMessage(socket: Socket): boolean { return this.admissions.takeMessage(socket); }

  message(socket: Socket, message: Record<string, unknown>, raw: string): Promise<void> {
    // Bun may deliver close immediately after the final data frame. Forward it
    // in the message callback before disconnect removes the rendezvous.
    if (message.t !== "pair_open" && message.t !== "pair_join") {
      return this.handleMessage(socket, message, raw);
    }
    return this.actors.run("pair", () => this.handleMessage(socket, message, raw));
  }

  private async handleMessage(socket: Socket, message: Record<string, unknown>, raw: string): Promise<void> {
    if (!this.admissions.has(socket)) return;
    const reject = (code: string) => this.send(socket, { v: 0, t: "rejected", ...(validRv(message.rv) ? { rv: message.rv } : {}), code });
    const at = this.now();
    const current = this.sockets.get(socket);
    if (this.expire(socket)) return;
    const parsed = parsePairMessage(message, raw);
    if (typeof parsed === "string") return reject(parsed);
    const { rv, t, proto: requestedProto } = parsed;
    if (t === "pair_open" || t === "pair_join") {
      if (!this.takeAttempt(socket.data.ip, at)) return reject("rate_limit");
      if (current) return reject("rv_busy");
      const live = this.entries.get(rv);
      if (live && live.expiresAt <= at) this.end(live);
      const target = this.entries.get(rv);
      if (t === "pair_open") {
        if (target || await this.store.pairBurned(rv, at)) return reject("rv_busy");
        const pair = { rv, expiresAt: at + PAIR_TTL, openerProto: requestedProto, opener: socket, openedMessages: 0, joinedMessages: 0 };
        await this.store.burnPair(rv, pair.expiresAt + PAIR_BURN);
        if (!this.admissions.has(socket)) return;
        this.entries.set(rv, pair);
        this.sockets.set(socket, pair);
        return this.send(socket, { v: 0, t: "pair_opened", rv, expiresAt: pair.expiresAt });
      }
      if (!target) return reject(await this.store.pairBurned(rv, at) ? "rv_busy" : "rv_not_found");
      if (target.joiner) return reject("rv_busy");
      target.joiner = socket;
      this.sockets.set(socket, target);
      const negotiated = Math.min(target.openerProto, requestedProto);
      const peer = negotiated === 1 ? { v: 0, t: "pair_peer", rv, proto: 1 } : { v: 0, t: "pair_peer", rv };
      this.send(target.opener, peer);
      return this.send(socket, peer);
    }
    if (!current || current.rv !== rv) return reject("rv_not_found");
    if (t === "pair_close") return this.end(current);
    if (!parsed.valid) return reject("invalid");
    if (!current.joiner) return reject("rv_not_connected");
    const isOpener = current.opener === socket;
    const count = isOpener ? "openedMessages" : "joinedMessages";
    if (current[count] === MAX_MESSAGES) return reject("message_limit");
    current[count]++;
    this.forward(isOpener ? current.joiner : current.opener, raw);
  }

  disconnect(socket: Socket): void {
    this.admissions.remove(socket);
    const pair = this.sockets.get(socket);
    if (pair) this.end(pair);
  }

  expire(socket: Socket): boolean {
    const pair = this.sockets.get(socket);
    if (pair) {
      if (this.now() < pair.expiresAt) return false;
      this.end(pair);
    } else {
      if (!this.admissions.expired(socket)) return false;
      this.close(socket, 1008, "pair admission timeout");
    }
    return true;
  }

  async prune(at: number): Promise<void> {
    await this.store.prunePairBurns(at);
    for (const [ip, attempts] of this.attempts) {
      if (attempts.at(-1)! <= at - MINUTE) this.attempts.delete(ip);
    }
  }

  private takeAttempt(ip: string, at: number): boolean {
    const attempts = (this.attempts.get(ip) ?? []).filter(time => time > at - MINUTE);
    if (attempts.length >= PAIR_ATTEMPTS) return false;
    attempts.push(at);
    this.attempts.set(ip, attempts);
    return true;
  }

  private end(pair: Rendezvous<Socket>): void {
    this.entries.delete(pair.rv);
    this.sockets.delete(pair.opener);
    if (pair.joiner) this.sockets.delete(pair.joiner);
    this.onRoomEnd?.(pair.rv);
    try {
      void Promise.resolve(this.store.burnPair(pair.rv, Math.min(this.now(), pair.expiresAt) + PAIR_BURN)).catch(() => {});
    } catch {
      // The provisional burn was persisted at open and already covers TTL plus the full burn period.
    }
    this.close(pair.opener, 1000, "pair ended");
    if (pair.joiner) this.close(pair.joiner, 1000, "pair ended");
  }
}
