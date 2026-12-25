import type { Cluster } from "@bosun/cluster";
import { lua } from "@bosun/cluster";
import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface BudgetLimit { perSecond: number; burst: number }

const utf8 = new TextEncoder();

/** Redis key material for a value that is itself a credential. Redis never sees the credential. */
export const credentialKey = (value: string) => b64u(sha256(utf8.encode(value)));

const spend = lua(`
local t = redis.call('TIME')
local now = t[1] * 1000 + t[2] / 1000
local left = {}
for i = 1, 2 do
  local rate, burst = tonumber(ARGV[i * 2 - 1]), tonumber(ARGV[i * 2])
  local row = redis.call('HMGET', KEYS[i], 'left', 'at')
  left[i] = burst
  if row[1] then left[i] = math.min(burst, tonumber(row[1]) + math.max(0, now - tonumber(row[2])) * rate / 1000) end
  if left[i] < 1 then return 0 end
end
for i = 1, 2 do
  local rate, burst = tonumber(ARGV[i * 2 - 1]), tonumber(ARGV[i * 2])
  redis.call('HSET', KEYS[i], 'left', string.format('%.6f', left[i] - 1), 'at', string.format('%.3f', now))
  redis.call('PEXPIRE', KEYS[i], math.ceil(burst / rate * 1000))
end
return 1`);

/** The token buckets of `MessageBudget`, shared by all replicas: one for the service and one for each key. */
export class SharedBudget {
  constructor(private readonly cluster: Cluster, private readonly name: string, private readonly service: BudgetLimit,
    private readonly each: BudgetLimit) {}

  async take(key: string | undefined): Promise<boolean> {
    const { link } = this.cluster;
    return await link.script<number>(spend, [link.key("b", this.name), link.key("b", this.name, key ?? "")],
      [this.service.perSecond, this.service.burst, this.each.perSecond, this.each.burst]) === 1;
  }
}

/** Records a nonce once. False if any replica has recorded it before. */
export async function claimNonce(cluster: Cluster, scope: string, nonce: string, ttlMs: number): Promise<boolean> {
  return await cluster.link.call("SET", cluster.link.key("nonce", scope, nonce), "1", "NX", "PX", Math.max(1, Math.ceil(ttlMs))) === "OK";
}

const consume = lua(`
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local window, max = tonumber(ARGV[1]), tonumber(ARGV[2])
local row = redis.call('HMGET', KEYS[1], 'count', 'last')
local count = 0
if row[1] and now - tonumber(row[2]) < window then
  count = tonumber(row[1])
  if count >= max then return math.ceil((tonumber(row[2]) + window - now) / 1000) end
end
redis.call('HSET', KEYS[1], 'count', count + 1, 'last', now)
redis.call('PEXPIRE', KEYS[1], window)
return 0`);

/** Better Auth's rolling request limit with its own decision rule, on Redis time. */
export function sharedAuthRateLimit(cluster: Cluster) {
  return {
    async consume(key: string, rule: { window: number; max: number }) {
      const wait = await cluster.link.script<number>(consume, [cluster.link.key("auth", key)], [rule.window * 1000, rule.max]);
      return { allowed: wait === 0, retryAfter: wait === 0 ? null : Math.max(1, wait) };
    },
  };
}

/** Encrypts short-lived state that holds a session before it leaves this process. */
export class StateCipher {
  private readonly key: Uint8Array;
  constructor(secret: string, purpose: string) { this.key = sha256(utf8.encode(`bosun/shared-state/v1/${purpose}`), utf8.encode(secret)); }

  seal(value: unknown, context: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce).setAAD(utf8.encode(context));
    return Buffer.concat([nonce, cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  }

  open<T>(sealed: string, context: string): T {
    const data = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12)).setAAD(utf8.encode(context));
    decipher.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString("utf8")) as T;
  }
}
