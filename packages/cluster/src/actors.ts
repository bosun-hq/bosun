import { AsyncLocalStorage } from "node:async_hooks";
import type { AccountBus } from "./bus.ts";
import { CoordinationError, lua, type RedisLink } from "./link.ts";

/** The account lock may belong to another replica now. */
export class LeaseLostError extends CoordinationError {
  constructor() {
    super("account lease lost");
    this.name = "LeaseLostError";
  }
}

// KEYS: lock, waiting flag, event counter, locks of the instance. ARGV: token, ttl, account.
const acquire = lua(`
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then
  redis.call('SADD', KEYS[4], ARGV[3])
  return redis.call('GET', KEYS[3]) or '0'
end
redis.call('SET', KEYS[2], '1', 'PX', 1000)
return false`);
const release = lua(`
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[4], ARGV[3])
return redis.call('DEL', KEYS[2])`);
const renew = lua(`
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])`);

interface Turn { run: () => Promise<void>; reject: (error: unknown) => void; deadline: number }
interface Lease { account: string; keys: string[]; token: string; validUntil: number; done?: true }

export interface ActorTimes {
  ttlMs: number;
  /** How long a turn waits for the lock before it fails. */
  waitMs: number;
  /** How long one replica may keep the lock while it has more turns for the account. */
  holdMs: number;
}
const SAFETY_MS = 1000;

/**
 * Runs the turns of one account one at a time across all replicas, in arrival order within a replica.
 *
 * A Redis lock with an expiry cannot stop a replica that pauses at the wrong moment, so it is not what keeps the data
 * correct: PostgreSQL transactions still check heads and take the account's row lock. The lock gives turns a stable
 * view between their reads and writes. `fence` refuses new transactions once the lease may have run out.
 */
export class AccountActors {
  private readonly queues = new Map<string, Turn[]>();
  private readonly held = new Set<Lease>();
  private readonly context = new AsyncLocalStorage<Lease>();
  private readonly renewal: ReturnType<typeof setInterval>;

  constructor(private readonly link: RedisLink, private readonly bus: AccountBus, private readonly instance: string,
    private readonly times: ActorTimes = { ttlMs: 10_000, waitMs: 15_000, holdMs: 25 }) {
    this.renewal = setInterval(() => { for (const lease of this.held) void this.renew(lease); }, times.ttlMs / 4);
    this.renewal.unref();
  }

  run<T>(account: string, fn: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const turn: Turn = {
        run: async () => { try { resolve(await fn()); } catch (error) { reject(error); } },
        reject,
        deadline: performance.now() + this.times.waitMs,
      };
      const queue = this.queues.get(account);
      if (queue) { queue.push(turn); return; }
      const created = [turn];
      this.queues.set(account, created);
      void this.pump(account, created);
    });
  }

  /** Throws when the current turn may have lost its lease. Does nothing outside a turn, or in work that outlived one. */
  fence(): void {
    const lease = this.context.getStore();
    if (lease && !lease.done && performance.now() > lease.validUntil - SAFETY_MS) throw new LeaseLostError();
  }

  close() { clearInterval(this.renewal); }

  private async pump(account: string, queue: Turn[]) {
    while (queue.length) {
      const lease = await this.lock(account, queue);
      if (!lease) continue;
      const until = performance.now() + this.times.holdMs;
      do {
        const turn = queue.shift()!;
        await this.context.run(lease, turn.run);
      } while (queue.length && performance.now() < until);
      const releasing = this.unlock(lease);
      if (queue.length) {
        // Let a waiting replica in before this one asks for the lock again.
        if (await releasing) await Bun.sleep(4 + Math.random() * 4);
      }
    }
    this.queues.delete(account);
  }

  private keys(account: string) {
    return [this.link.key("l", account), this.link.key("lw", account), this.link.key("n", account),
      this.link.key("i", this.instance, "l")];
  }

  private async lock(account: string, queue: Turn[]): Promise<Lease | undefined> {
    const keys = this.keys(account);
    const token = `${this.instance}:${crypto.randomUUID()}`;
    for (let delay = 1; ; delay = Math.min(delay * 1.6, 20)) {
      const at = performance.now();
      while (queue.length && queue[0]!.deadline <= at) queue.shift()!.reject(new CoordinationError("account lock timed out"));
      if (!queue.length) return;
      let counter: string | null;
      try { counter = await this.link.script<string | null>(acquire, keys, [token, this.times.ttlMs, account]); }
      catch {
        // The command can have taken the lock. Give it back, or let it expire, before the next attempt.
        void this.link.script(release, keys, [token, "", account]).catch(() => {});
        await Bun.sleep(50 + Math.random() * 50);
        continue;
      }
      if (counter === null) {
        await Bun.sleep(delay * (0.5 + Math.random()));
        continue;
      }
      const lease = { account, keys, token, validUntil: at + this.times.ttlMs };
      this.held.add(lease);
      try {
        // Turns must see everything that earlier turns on other replicas announced.
        await this.bus.barrier(account, Number(counter));
        return lease;
      } catch {
        await this.unlock(lease);
      }
    }
  }

  /** Reports whether another replica was waiting. */
  private async unlock(lease: Lease): Promise<boolean> {
    lease.done = true;
    this.held.delete(lease);
    try {
      const result = await this.link.script<number>(release, lease.keys, [lease.token, "", lease.account]);
      // Another replica may have run turns at the same time, so nobody can rely on the order of events.
      if (result === -1) void this.bus.requestResync(lease.account).catch(() => {});
      return result === 1;
    } catch {
      this.bus.markUndelivered(lease.account);
      return false;
    }
  }

  private async renew(lease: Lease) {
    const at = performance.now();
    try {
      if (await this.link.script<number>(renew, lease.keys, [lease.token, this.times.ttlMs])) lease.validUntil = at + this.times.ttlMs;
      else lease.validUntil = 0;
    } catch { /* The lease runs out unless a later renewal succeeds. */ }
  }
}
