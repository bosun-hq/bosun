import { lua, type RedisLink } from "./link.ts";

const take = lua(`
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local limit, period = tonumber(ARGV[1]), tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - period)
if redis.call('ZCARD', KEYS[1]) >= limit then
  local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return math.max(1, first[2] + period - now)
end
if ARGV[3] ~= '' then
  redis.call('ZADD', KEYS[1], now, ARGV[3])
  redis.call('PEXPIRE', KEYS[1], period)
end
return 0`);

/** A sliding window shared by every replica. Redis time decides, so clock differences between replicas do not matter. */
export class SharedWindow {
  constructor(private readonly link: RedisLink, private readonly name: string, private readonly limit: number,
    private readonly periodMs = 60_000) {}

  /** Admits one event. Returns 0, or the milliseconds until the window has room. */
  take(key: string): Promise<number> {
    return this.link.script<number>(take, [this.link.key("w", this.name, key)], [this.limit, this.periodMs, crypto.randomUUID()]);
  }

  /** Milliseconds until the window has room, without using it. */
  check(key: string): Promise<number> {
    return this.link.script<number>(take, [this.link.key("w", this.name, key)], [this.limit, this.periodMs, ""]);
  }
}
