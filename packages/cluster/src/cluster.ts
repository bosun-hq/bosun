import { AccountActors, type ActorTimes } from "./actors.ts";
import { AccountBus, type BusHandler } from "./bus.ts";
import { CoordinationError, lua, RedisLink } from "./link.ts";
import { parseRedisUrl } from "./url.ts";
import { SharedWindow } from "./window.ts";

export type PeerHandler = (from: string, body: string) => void;

export interface ClusterOptions {
  url: string;
  /** Separates the keys of services and deployments that share a Redis database. */
  prefix: string;
  handler: BusHandler;
  /** Direct messages from other replicas, in the order each replica sent them. */
  peer?: PeerHandler;
  /** Called when this replica could not renew its membership in time, and when it can work again. */
  membership?: (held: boolean) => void;
  /** Others treat a replica as dead when it has not renewed its membership for this long. */
  memberTtlMs?: number;
  heartbeatMs?: number;
  actors?: ActorTimes;
}

// KEYS: members. ARGV: instance, ttl. Returns 1 if this instance was a member until now.
const beat = lua(`
local t = redis.call('TIME')
local known = redis.call('ZSCORE', KEYS[1], ARGV[1])
redis.call('ZADD', KEYS[1], t[1] * 1000 + math.floor(t[2] / 1000) + ARGV[2], ARGV[1])
return known and 1 or 0`);
const expired = lua(`
local t = redis.call('TIME')
return redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', t[1] * 1000 + math.floor(t[2] / 1000))`);
const bury = lua(`
local t = redis.call('TIME')
local expires = redis.call('ZSCORE', KEYS[1], ARGV[1])
if expires and tonumber(expires) > t[1] * 1000 + math.floor(t[2] / 1000) then return 0 end
if redis.call('SCARD', KEYS[2]) > 0 or redis.call('SCARD', KEYS[3]) > 0 then return 0 end
return redis.call('ZREM', KEYS[1], ARGV[1])`);

export type Cluster = Awaited<ReturnType<typeof connectCluster>>;

/** Joins a replica to the others that use the same Redis database and prefix. Rejects if Redis is unreachable. */
export async function connectCluster(options: ClusterOptions) {
  const url = parseRedisUrl(options.url);
  const ttl = options.memberTtlMs ?? 8000;
  const interval = options.heartbeatMs ?? 2000;
  if (interval * 2 > ttl) throw new Error("The membership must outlive two heartbeats");
  const instance = crypto.randomUUID();
  const redis = RedisLink.client(url, `bosun-${instance}`);
  const subscriber = RedisLink.client(url, `bosun-sub-${instance}`);
  const link = new RedisLink(redis, options.prefix);
  const members = link.key("members");
  const inbox = link.key("p", instance);
  const bus = new AccountBus(link, subscriber, instance, options.handler);
  const actors = new AccountActors(link, bus, instance, options.actors);

  let closed = false;
  // A member stops relying on its registrations a little before others may remove them.
  let heldUntil = 0;
  let held = false;
  let beating: Promise<void> | undefined;
  let flushing: Promise<void> | undefined;
  let subscribed = false;
  for (const client of [redis, subscriber]) client.on("error", () => { /* Every caller sees its own failure. */ });
  redis.on("ready", () => { if (held || heldUntil) void heartbeat(); });
  subscriber.on("close", () => { subscribed = false; });
  subscriber.on("message", (channel: string, message: string) => {
    if (bus.receive(channel, message) || channel !== inbox) return;
    const split = message.indexOf("\n");
    if (split === 0) { actors.granted(message.slice(1)); return; }
    options.peer?.(message.slice(0, split), message.slice(split + 1));
  });

  async function subscribe() {
    subscribed = false;
    await subscriber.subscribe(inbox);
    await bus.reconnected();
    subscribed = true;
  }

  const isHeld = () => held && performance.now() < heldUntil;

  function setHeld(value: boolean) {
    if (held === value) return;
    held = value;
    options.membership?.(value);
  }

  async function beatOnce() {
    const at = performance.now();
    try {
      const known = await link.script<number>(beat, [members], [instance, ttl]);
      const first = heldUntil === 0;
      heldUntil = at + ttl - Math.min(1000, ttl / 4);
      if (!known && !first) void bus.reloadAll();
      // Pub/Sub has no keepalive of its own. Without an answer the connection is replaced.
      if (subscriber.status === "ready") await subscriber.ping();
      if (closed) return;
      if (performance.now() < heldUntil && subscribed) setHeld(true);
      flushing ??= bus.flush().catch(() => {}).finally(() => { flushing = undefined; });
    } catch {
      if (closed) return;
      if (redis.status === "ready" && performance.now() - at >= 2900) redis.disconnect(true);
      if (subscriber.status === "ready" && performance.now() - at >= 2900) subscriber.disconnect(true);
    }
  }
  function heartbeat(): Promise<void> {
    return beating ??= beatOnce().finally(() => { beating = undefined; });
  }

  async function reapDead() {
    for (const dead of await link.script<string[]>(expired, [members])) {
      if (dead === instance) continue;
      const accounts = link.key("i", dead, "a"), locks = link.key("i", dead, "l");
      const interrupted = new Set(await link.call<string[]>("SMEMBERS", locks));
      for (const account of new Set([...await link.call<string[]>("SMEMBERS", accounts), ...interrupted])) {
        await bus.reap(dead, account, interrupted.has(account), members);
        await link.call("SREM", accounts, account);
        await link.call("SREM", locks, account);
      }
      await link.script(bury, [members, accounts, locks], [dead]);
    }
  }
  let reaping = false;
  const timer = setInterval(() => {
    if (closed) return;
    if (held && performance.now() >= heldUntil) setHeld(false);
    void heartbeat();
    if (reaping || !isHeld()) return;
    reaping = true;
    void reapDead().catch(() => {}).finally(() => { reaping = false; });
  }, interval);
  // The fence must not wait for the next heartbeat.
  const watchdog = setInterval(() => { if (held && performance.now() >= heldUntil) setHeld(false); }, 100);

  try {
    await Promise.all([redis.connect(), subscriber.connect()]);
    await subscribe();
    subscriber.on("ready", () => {
      const retry = () => {
        void subscribe().then(() => heartbeat()).catch(() => { if (!closed && subscriber.status === "ready") setTimeout(retry, 200); });
      };
      retry();
    });
    await heartbeat();
    if (!isHeld()) throw new Error("Unable to join the cluster");
  } catch (error) {
    await close();
    throw new CoordinationError("Unable to reach the coordination service", { cause: error });
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    clearInterval(watchdog);
    actors.close();
    bus.close();
    // Expire at once, so that others clean up without waiting for the timeout.
    await link.call("ZADD", members, 1, instance).catch(() => {});
    // Redis must have dropped the subscriptions before this returns, so that others see the replica as gone.
    await Promise.race([Promise.allSettled([subscriber.quit(), redis.quit()]), Bun.sleep(500)]);
    redis.disconnect();
    subscriber.disconnect();
  }

  return {
    instance, link, bus, actors, close,
    /** False when other replicas may already have removed this one's registrations. */
    held: isHeld,
    /** False while messages from other replicas, such as answers to `send`, would be lost. */
    listening: () => subscribed && redis.status === "ready",
    /** False once a replica has not renewed its membership in time. */
    async alive(target: string): Promise<boolean> {
      return await link.call<string | null>("ZSCORE", members, target) !== null &&
        !(await link.script<string[]>(expired, [members])).includes(target);
    },
    /** Every replica that is alive, with this one. */
    async members(): Promise<string[]> {
      const [all, dead] = await Promise.all([
        link.call<string[]>("ZRANGE", members, 0, -1), link.script<string[]>(expired, [members]),
      ]);
      return all.filter(member => !dead.includes(member));
    },
    /** The number of other replicas that are alive. */
    async others(): Promise<number> {
      const [total, dead] = await Promise.all([
        link.call<number>("ZCARD", members), link.script<string[]>(expired, [members]),
      ]);
      return Math.max(0, total - dead.length - 1);
    },
    window: (name: string, limit: number, periodMs?: number) => new SharedWindow(link, name, limit, periodMs),
    /** Sends to one replica. False if it is not listening. */
    async send(target: string, body: string): Promise<boolean> {
      return await link.call<number>("PUBLISH", link.key("p", target), `${instance}\n${body}`) > 0;
    },
    /** True for one replica in each period. Periodic work uses it to run once for all replicas. */
    async turn(job: string, periodMs: number): Promise<boolean> {
      return await link.call("SET", link.key("job", job), instance, "NX", "PX", Math.floor(periodMs * 0.9)) === "OK";
    },
  };
}
