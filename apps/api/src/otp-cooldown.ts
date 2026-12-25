import type { Cluster } from "@bosun/cluster";
import { lua } from "@bosun/cluster";
import { InProcessActorHost } from "./actor.ts";
import { credentialKey } from "./shared-state.ts";

export const OTP_COOLDOWN_SECONDS = 60;
const COOLDOWN_MS = OTP_COOLDOWN_SECONDS * 1000;
const MAX_COOLDOWNS = 8_192;

/** Runs `send` unless the address had a code in the last minute. A send that fails does not start the minute. */
export interface OtpCooldown {
  run(type: string, email: string, send: () => Promise<Response>): Promise<Response | { retryAfter: number }>;
}

const seconds = (ms: number) => Math.min(OTP_COOLDOWN_SECONDS, Math.max(1, Math.ceil(ms / 1000)));

async function attempt(send: () => Promise<Response>, release: () => unknown): Promise<Response> {
  let response: Response;
  try { response = await send(); } catch (error) { await release(); throw error; }
  if (!response.ok) await release();
  return response;
}

export function localOtpCooldown(now: () => number): OtpCooldown {
  const actors = new InProcessActorHost();
  const until = new Map<string, number>();
  return {
    run: (type, email, send) => actors.run(email, async () => {
      const key = `${type}:${email}`;
      const at = now();
      const current = until.get(key);
      if (current !== undefined && at < current) return { retryAfter: seconds(current - at) };
      for (const [entry, expires] of until) if (expires <= at) until.delete(entry);
      while (until.size >= MAX_COOLDOWNS) until.delete(until.keys().next().value!);
      const reserved = at + COOLDOWN_MS;
      until.set(key, reserved);
      return attempt(send, () => { if (until.get(key) === reserved) until.delete(key); });
    }),
  };
}

const reserve = lua(`
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return 0 end
return math.max(1, redis.call('PTTL', KEYS[1]))`);
const release = lua(`
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`);

export function sharedOtpCooldown(cluster: Cluster): OtpCooldown {
  return {
    async run(type, email, send) {
      const keys = [cluster.link.key("otp", type, credentialKey(email))];
      const token = crypto.randomUUID();
      const wait = await cluster.link.script<number>(reserve, keys, [token, COOLDOWN_MS]);
      if (wait > 0) return { retryAfter: seconds(wait) };
      // A reservation that cannot be given back ends by itself.
      return attempt(send, () => cluster.link.script(release, keys, [token]).catch(() => {}));
    },
  };
}
