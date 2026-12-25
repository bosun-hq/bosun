import type { Cluster } from "@bosun/cluster";
import { CoordinationError, lua } from "@bosun/cluster";
import { InProcessActorHost } from "./actor.ts";
import {
  MAX_MESSAGES, MAX_PER_IP, PAIR_ATTEMPTS, PAIR_BURN, PAIR_TTL, PairAdmissions, parsePairMessage, validRv,
  type PairHost, type PairHooks,
} from "./pair.ts";
import type { PgStore } from "./pg-store.ts";
import type { Store } from "./store.ts";

const CHECK_MS = 5_000;
const ACK_MS = 5_000;
const END_RETRY_MS = 1_000;

// A room is a hash with the opener's and joiner's replica and connection. It expires with the rendezvous.
const openRoom = lua(`
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'expires', ARGV[1], 'proto', ARGV[2], 'openerAt', ARGV[3], 'opener', ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1`);
const readyRoom = lua(`
if redis.call('HGET', KEYS[1], 'opener') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'ready', '1')
return 1`);
const joinRoom = lua(`
local room = redis.call('HMGET', KEYS[1], 'ready', 'joiner', 'expires', 'proto', 'openerAt', 'opener')
if not room[6] then return {'missing'} end
if not room[1] then return {'opening'} end
if room[2] then return {'busy'} end
redis.call('HSET', KEYS[1], 'joinerAt', ARGV[1], 'joiner', ARGV[2])
return {'joined', room[3], room[4], room[5], room[6]}`);
const endRoom = lua(`
local room = redis.call('HMGET', KEYS[1], 'opener', 'joiner')
if room[1] ~= ARGV[1] and room[2] ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])`);
const enter = lua(`
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + ARGV[3], ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`);

interface Peer { instance: string; connection: string }
interface Seat<Socket> {
  socket: Socket;
  connection: string;
  rv: string;
  expiresAt: number;
  /** The client knows that the room exists, so messages about the peer may follow. */
  announced: boolean;
  early: string[];
  peer?: Peer;
  sent: number;
  received: number;
  acknowledged: number;
  ackTimer?: ReturnType<typeof setTimeout>;
  nextCheck: number;
  checking: boolean;
}
type Wire = { p: "pair"; to: string; from: string } & (
  | { k: "joined"; raw: string }
  | { k: "message"; seq: number; raw: string }
  | { k: "ack"; seq: number }
  | { k: "end" });

/**
 * Rendezvous between sockets on any two replicas. Redis holds who is in a room; messages go directly between the two
 * replicas and are numbered and acknowledged. Anything that could have lost one ends the room, and the devices start over.
 */
export class SharedPairings<Socket extends { data: { ip: string } }> implements PairHost<Socket> {
  private readonly admissions: PairAdmissions<Socket>;
  private readonly connections = new Map<Socket, { id: string; entered: Promise<boolean> }>();
  private readonly seats = new Map<Socket, Seat<Socket>>();
  private readonly byConnection = new Map<string, Seat<Socket>>();
  private readonly actors = new InProcessActorHost();
  private readonly attempts;

  constructor(private readonly cluster: Cluster, private readonly store: Store | PgStore, private readonly now: () => number,
    maxConnections: number, admissionTimeoutMs: number, private readonly hooks: PairHooks<Socket>) {
    this.admissions = new PairAdmissions(maxConnections, admissionTimeoutMs);
    this.attempts = cluster.window("pair-attempt", PAIR_ATTEMPTS);
  }

  private roomKey(rv: string) { return this.cluster.link.key("room", rv); }
  private ipKey(ip: string) { return this.cluster.link.key("pair-ip", ip); }

  async announcementStatus(rv: string, expiresAt: number): Promise<"expired" | "rv_busy" | undefined> {
    const [ready, expires, joiner] = await this.cluster.link.call<(string | null)[]>("HMGET", this.roomKey(rv), "ready", "expires", "joiner");
    if (!ready || expiresAt <= this.now() || expiresAt > Number(expires)) return "expired";
    if (joiner) return "rv_busy";
  }

  /** The limit for each address counts all replicas. It is known by the time the first pair message is handled. */
  admit(socket: Socket): boolean {
    if (!this.admissions.admit(socket)) return false;
    const id = crypto.randomUUID();
    const entered = this.cluster.link.script<number>(enter, [this.ipKey(socket.data.ip)], [id, MAX_PER_IP, PAIR_TTL + 60_000])
      .then(result => {
        if (result !== 1) this.hooks.close(socket, 1013, "pair connection limit");
        return result === 1;
      }, () => {
        this.unavailable(socket);
        return false;
      });
    this.connections.set(socket, { id, entered });
    return true;
  }

  takeMessage(socket: Socket): boolean { return this.admissions.takeMessage(socket); }

  message(socket: Socket, message: Record<string, unknown>, raw: string): Promise<void> {
    const connection = this.connections.get(socket);
    if (!connection) return Promise.resolve();
    // Every step waits for Redis, so a socket's messages and its close need an explicit order.
    return this.actors.run(connection.id, async () => {
      if (!await connection.entered) return;
      try { await this.handleMessage(socket, connection.id, message, raw); }
      catch (error) {
        if (!(error instanceof CoordinationError)) throw error;
        await this.end(this.seats.get(socket));
        this.unavailable(socket);
      }
    });
  }

  private unavailable(socket: Socket) { this.hooks.close(socket, 1013, "pairing unavailable"); }

  private async handleMessage(socket: Socket, connection: string, message: Record<string, unknown>, raw: string): Promise<void> {
    const reject = (code: string) => this.hooks.send(socket, {
      v: 0, t: "rejected", ...(validRv(message.rv) ? { rv: message.rv } : {}), code,
    });
    const at = this.now();
    const current = this.seats.get(socket);
    if (this.expire(socket)) return;
    const parsed = parsePairMessage(message, raw);
    if (typeof parsed === "string") return reject(parsed);
    const { rv, t, proto } = parsed;
    if (t === "pair_open" || t === "pair_join") {
      if (await this.attempts.take(socket.data.ip)) return reject("rate_limit");
      if (current) return reject("rv_busy");
      return t === "pair_open" ? this.open(socket, connection, rv, proto, at, reject) : this.join(socket, connection, rv, proto, at, reject);
    }
    if (!current || current.rv !== rv) return reject("rv_not_found");
    if (t === "pair_close") return this.end(current);
    if (!parsed.valid) return reject("invalid");
    if (!current.peer) return reject("rv_not_connected");
    if (current.sent === MAX_MESSAGES) return reject("message_limit");
    const seq = ++current.sent;
    if (!await this.tell(current, { k: "message", seq, raw })) return this.end(current);
    if (current.acknowledged >= current.sent) return;
    current.ackTimer ??= setTimeout(() => { void this.finish(current); }, ACK_MS);
  }

  private seat(socket: Socket, connection: string, rv: string, expiresAt: number): Seat<Socket> {
    const seat: Seat<Socket> = { socket, connection, rv, expiresAt, announced: false, early: [], sent: 0, received: 0,
      acknowledged: 0, nextCheck: performance.now() + CHECK_MS, checking: false };
    this.seats.set(socket, seat);
    this.byConnection.set(connection, seat);
    return seat;
  }

  private unseat(seat: Seat<Socket>) {
    clearTimeout(seat.ackTimer);
    this.seats.delete(seat.socket);
    this.byConnection.delete(seat.connection);
  }

  private async open(socket: Socket, connection: string, rv: string, proto: number, at: number, reject: (code: string) => void) {
    const { link, instance } = this.cluster;
    const expiresAt = at + PAIR_TTL;
    const key = [this.roomKey(rv)];
    const seat = this.seat(socket, connection, rv, expiresAt);
    // The room is claimed before the burn list is read, so two replicas cannot both find the code unused.
    let claimed = false;
    try {
      claimed = await link.script<number>(openRoom, key, [expiresAt, proto, instance, connection, PAIR_TTL]) === 1;
      if (!claimed || await this.store.pairBurned(rv, at)) {
        this.unseat(seat);
        if (claimed) await link.script(endRoom, key, [connection]);
        return reject("rv_busy");
      }
      await this.store.burnPair(rv, expiresAt + PAIR_BURN);
      if (await link.script<number>(readyRoom, key, [connection]) !== 1) return this.end(seat);
    } catch (error) {
      this.unseat(seat);
      this.retryEnd(seat);
      throw error;
    }
    if (!this.admissions.has(socket)) return this.end(seat);
    this.hooks.send(socket, { v: 0, t: "pair_opened", rv, expiresAt });
    seat.announced = true;
    for (const early of seat.early.splice(0)) this.hooks.forward(socket, early);
  }

  private async join(socket: Socket, connection: string, rv: string, proto: number, at: number, reject: (code: string) => void) {
    const { link, instance } = this.cluster;
    const missing = async () => reject(await this.store.pairBurned(rv, at) ? "rv_busy" : "rv_not_found");
    let room: string[];
    for (let attempt = 0; ; attempt++) {
      room = await link.script<string[]>(joinRoom, [this.roomKey(rv)], [instance, connection]);
      if (room[0] !== "opening" || attempt === 20) break;
      await Bun.sleep(50);
    }
    if (room[0] === "busy") return reject("rv_busy");
    if (room[0] !== "joined") return missing();
    const [, expires, openerProto, openerAt, opener] = room as [string, string, string, string, string];
    const seat = this.seat(socket, connection, rv, Number(expires));
    seat.peer = { instance: openerAt, connection: opener };
    const negotiated = Math.min(Number(openerProto), proto);
    const peer = negotiated === 1 ? { v: 0, t: "pair_peer", rv, proto: 1 } : { v: 0, t: "pair_peer", rv };
    if (Number(expires) <= this.now() || !this.admissions.has(socket) || !await this.tell(seat, { k: "joined", raw: JSON.stringify(peer) })) {
      return this.end(seat);
    }
    seat.announced = true;
    this.hooks.send(socket, peer);
    for (const early of seat.early.splice(0)) this.hooks.forward(socket, early);
  }

  private tell(seat: Seat<Socket>, body: Omit<Extract<Wire, { k: "joined" }>, "p" | "to" | "from">
    | Omit<Extract<Wire, { k: "message" }>, "p" | "to" | "from"> | { k: "ack"; seq: number } | { k: "end" }): Promise<boolean> {
    const { instance, connection } = seat.peer!;
    return this.cluster.send(instance, JSON.stringify({ p: "pair", to: connection, from: seat.connection, ...body }));
  }

  /** Handles a message from another replica, or from this one when both sockets are here. */
  receive(from: string, body: string): void {
    const message = JSON.parse(body) as Wire;
    const seat = this.byConnection.get(message.to);
    if (!seat) {
      if (message.k === "joined" || message.k === "message") {
        void this.cluster.send(from, JSON.stringify({ p: "pair", to: message.from, from: message.to, k: "end" })).catch(() => {});
      }
      return;
    }
    if (message.k === "joined") {
      if (seat.peer) return;
      seat.peer = { instance: from, connection: message.from };
      return this.deliver(seat, message.raw);
    }
    if (seat.peer?.connection !== message.from) return;
    if (message.k === "end") return void this.finish(seat);
    if (message.k === "ack") {
      seat.acknowledged = Math.max(seat.acknowledged, message.seq);
      if (seat.acknowledged < seat.sent) return;
      clearTimeout(seat.ackTimer);
      delete seat.ackTimer;
      return;
    }
    if (message.seq !== seat.received + 1) return void this.finish(seat);
    seat.received++;
    this.deliver(seat, message.raw);
    void this.tell(seat, { k: "ack", seq: message.seq }).catch(() => {});
  }

  private deliver(seat: Seat<Socket>, raw: string) {
    if (seat.announced) this.hooks.forward(seat.socket, raw);
    else seat.early.push(raw);
  }

  disconnect(socket: Socket): void {
    this.admissions.remove(socket);
    const connection = this.connections.get(socket);
    if (!connection) return;
    this.connections.delete(socket);
    void this.actors.run(connection.id, async () => {
      // The peer must get what this socket sent before it closed, so the end goes through the same queue.
      await this.end(this.seats.get(socket));
      if (await connection.entered) await this.cluster.link.call("ZREM", this.ipKey(socket.data.ip), connection.id).catch(() => {});
    });
  }

  expire(socket: Socket): boolean {
    const seat = this.seats.get(socket);
    if (!seat) {
      if (!this.admissions.expired(socket)) return false;
      this.hooks.close(socket, 1008, "pair admission timeout");
      return true;
    }
    if (this.now() >= seat.expiresAt) {
      void this.finish(seat);
      return true;
    }
    if (!seat.checking && performance.now() >= seat.nextCheck) void this.check(seat);
    return false;
  }

  /** Ends a room that Redis lost, or whose other side was on a replica that died. */
  private async check(seat: Seat<Socket>) {
    seat.checking = true;
    try {
      const [opener, joiner] = await this.cluster.link.call<(string | null)[]>("HMGET", this.roomKey(seat.rv), "opener", "joiner");
      const present = opener === seat.connection || joiner === seat.connection;
      // A seat without a room can also be one that is still being opened.
      let lost = (!present && seat.announced) || (seat.peer && !await this.cluster.alive(seat.peer.instance));
      if (!lost && !seat.peer && seat.announced && joiner) {
        // The notice about the joiner can still be on its way.
        await Bun.sleep(500);
        lost = !seat.peer;
      }
      if (lost) await this.finish(seat);
    } catch { /* Redis does not answer. The next check decides. */ }
    finally {
      seat.checking = false;
      seat.nextCheck = performance.now() + CHECK_MS;
    }
  }

  async prune(at: number): Promise<void> { await this.store.prunePairBurns(at); }

  private finish(seat: Seat<Socket>): Promise<void> {
    return this.end(seat).catch(() => {});
  }

  private async end(seat: Seat<Socket> | undefined): Promise<void> {
    if (!seat || this.byConnection.get(seat.connection) !== seat) return;
    this.unseat(seat);
    this.hooks.ended?.(seat.rv);
    // The burn written at open already covers the full time, so a failure here only leaves the code burned for longer.
    void Promise.resolve(this.store.burnPair(seat.rv, Math.min(this.now(), seat.expiresAt) + PAIR_BURN)).catch(() => {});
    this.hooks.close(seat.socket, 1000, "pair ended");
    this.retryEnd(seat);
  }

  /** Removes the room and tells the peer, again until Redis answers or the room has expired. */
  private retryEnd(seat: Seat<Socket>) {
    void (async () => {
      do {
        try {
          await this.cluster.link.script(endRoom, [this.roomKey(seat.rv)], [seat.connection]);
          if (seat.peer) await this.tell(seat, { k: "end" });
          return;
        } catch { await Bun.sleep(END_RETRY_MS); }
      } while (this.now() < seat.expiresAt);
    })();
  }
}
