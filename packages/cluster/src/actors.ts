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

// KEYS: lock, waiting tokens, event counter, locks of the instance. ARGV: token, ttl, account.
// Running it again with the same token is safe. The lock is free while others wait only after its holder died.
const acquire = lua(`
local owner = redis.call('GET', KEYS[1])
if not owner or owner == ARGV[1] then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  redis.call('LREM', KEYS[2], 0, ARGV[1])
  redis.call('SADD', KEYS[4], ARGV[3])
  return redis.call('GET', KEYS[3]) or '0'
end
if not redis.call('LPOS', KEYS[2], ARGV[1]) then redis.call('RPUSH', KEYS[2], ARGV[1]) end
redis.call('PEXPIRE', KEYS[2], 60000)
return false`);
// Hands the lock to the replica that has waited longest. It has ARGV[5] ms to confirm, in case it died.
// ARGV: token, account, inbox prefix, instance length, confirmation time.
const release = lua(`
redis.call('LREM', KEYS[2], 0, ARGV[1])
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
redis.call('SREM', KEYS[4], ARGV[2])
local waiting = redis.call('LPOP', KEYS[2])
if not waiting then return redis.call('DEL', KEYS[1]) end
redis.call('SET', KEYS[1], waiting, 'PX', ARGV[5])
return redis.call('PUBLISH', ARGV[3] .. string.sub(waiting, 1, ARGV[4]), '\\n' .. ARGV[2])`);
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
const CONFIRM_MS = 1000;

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
  private readonly grants = new Map<string, () => void>();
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

  /** True inside a turn of this account. Events of all earlier turns have been handled then, and no other turn runs. */
  holds(account: string): boolean {
    const lease = this.context.getStore();
    return lease?.account === account && !lease.done && performance.now() <= lease.validUntil - SAFETY_MS;
  }

  /** Another replica handed the lock of an account to this one. */
  granted(account: string) { this.grants.get(account)?.(); }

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
      await this.unlock(lease);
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
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      const at = performance.now();
      while (queue.length && queue[0]!.deadline <= at) queue.shift()!.reject(new CoordinationError("account lock timed out"));
      if (!queue.length) {
        void this.release(account, keys, token).catch(() => {});
        return;
      }
      const granted = Promise.withResolvers<void>();
      this.grants.set(account, granted.resolve);
      try {
        const counter = await this.link.script<string | null>(acquire, keys, [token, this.times.ttlMs, account]);
        if (counter === null) {
          // The message normally wakes it. Asking again covers a lost message and a holder that died.
          await Promise.race([granted.promise, Bun.sleep(delay * (0.5 + Math.random()))]);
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
      } catch {
        // The command can have taken the lock. The next attempt with this token finds out.
        await Bun.sleep(50 + Math.random() * 50);
      } finally {
        this.grants.delete(account);
      }
    }
  }

  private release(account: string, keys: string[], token: string) {
    return this.link.script<number>(release, keys, [token, account, this.link.key("p", ""), this.instance.length, CONFIRM_MS]);
  }

  private async unlock(lease: Lease): Promise<void> {
    lease.done = true;
    this.held.delete(lease);
    try {
      // Another replica may have run turns at the same time, so nobody can rely on the order of events.
      if (await this.release(lease.account, lease.keys, lease.token) === -1) void this.bus.requestResync(lease.account).catch(() => {});
    } catch {
      this.bus.markUndelivered(lease.account);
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
