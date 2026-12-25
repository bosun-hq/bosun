import type { Cluster } from "@bosun/cluster";
import { lua } from "@bosun/cluster";
import { isDeviceId } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { credentialKey } from "./shared-state.ts";

const TTL = 300_000;
const POLL_INTERVAL = 2_000;
const MAX_PENDING_PER_IP = 10;
const MAX_PENDING_GLOBAL = 2_048;
const APPROVE_LIMIT_PER_ACCOUNT = 20;
const APPROVE_WINDOW_MS = 60_000;
const MAX_APPROVE_BUCKETS = 4_096;
const MAX_SESSION_RETRY_ATTEMPTS = 5;

interface Challenge {
  device: string;
  ip: string;
  userCode: string;
  expiresAt: number;
  pollAfter: number;
  binding?: MachineBinding;
}

interface MachineBinding {
  account: string;
  user: string;
  ip: string;
  device: string;
  expiresAt: number;
  inFlight?: boolean;
  attempts?: number;
}

type Awaitable<T> = T | Promise<T>;
type Failure = { error: "invalid" | "rate_limit" | "expired"; status: 400 | 410 | 429 };
export interface MachineSignIn {
  start(device: unknown, ip: string): Awaitable<Failure | { error?: never; poll: string; userCode: string; expiresAt: number; intervalMs: number }>;
  approve(code: string, account: string, user: string): Awaitable<"rate_limit" | "invalid" | undefined>;
  issueDirect(account: string, user: string, device: string, ip: string): Awaitable<Failure | { error?: never; session: string; account: string; expiresAt: number }>;
  poll(key: unknown): Awaitable<Failure | { error?: never; pending: true } | { error?: never; session: string; account: string }>;
  session(token: string): Awaitable<Pick<MachineBinding, "account" | "user" | "device"> | undefined>;
  reserve(token: string): Awaitable<"ok" | "invalid" | "in_flight">;
  release(token: string): Awaitable<void>;
  consume(token: string): Awaitable<boolean>;
}

const newUserCode = () => Array.from(crypto.getRandomValues(new Uint8Array(5)), byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
const credential = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

export function machineSignIn(now: () => number, cluster?: Cluster): MachineSignIn {
  if (cluster) return sharedMachineSignIn(cluster);
  const pending = new Map<string, Challenge>();
  const sessions = new Map<string, MachineBinding>();
  const approveBuckets = new Map<string, { count: number; resetAt: number }>();

  function prune() {
    const at = now();
    for (const [key, challenge] of pending) if (challenge.expiresAt <= at) pending.delete(key);
    for (const [key, binding] of sessions) if (binding.expiresAt <= at) sessions.delete(key);
    for (const [key, bucket] of approveBuckets) if (bucket.resetAt <= at) approveBuckets.delete(key);
  }

  return {
    start(device: unknown, ip: string) {
      if (!isDeviceId(device)) return { error: "invalid", status: 400 } as const;
      prune();
      const sourceCount = [...pending.values(), ...sessions.values()].filter(record => record.ip === ip).length;
      if (sourceCount >= MAX_PENDING_PER_IP || pending.size + sessions.size >= MAX_PENDING_GLOBAL) {
        return { error: "rate_limit", status: 429 } as const;
      }
      let userCode: string;
      do {
        userCode = newUserCode();
      } while (Array.from(pending.values()).some(challenge => challenge.userCode === userCode));
      const poll = credential();
      const expiresAt = now() + TTL;
      pending.set(poll, { device, ip, userCode, expiresAt, pollAfter: now() });
      return { poll, userCode, expiresAt, intervalMs: POLL_INTERVAL } as const;
    },
    approve(code: string, account: string, user: string) {
      const at = now();
      prune();
      let bucket = approveBuckets.get(account);
      if (!bucket || at >= bucket.resetAt) {
        if (!bucket && approveBuckets.size >= MAX_APPROVE_BUCKETS) {
          const oldest = approveBuckets.keys().next().value;
          if (oldest !== undefined) approveBuckets.delete(oldest);
        }
        bucket = { count: 0, resetAt: at + APPROVE_WINDOW_MS };
        approveBuckets.set(account, bucket);
      }
      if (++bucket.count > APPROVE_LIMIT_PER_ACCOUNT) return "rate_limit";
      const normalized = code.trim().toUpperCase();
      if (!/^[0-9A-F]{10}$/.test(normalized)) return "invalid";
      const challenge = Array.from(pending.values()).find(candidate => candidate.userCode === normalized);
      if (!challenge || challenge.binding) return "invalid";
      challenge.binding = { account, user, ip: challenge.ip, device: challenge.device, expiresAt: at + TTL };
    },
    /** Issues a direct device-scoped machine token after headless email OTP verification. */
    issueDirect(account: string, user: string, device: string, ip: string) {
      if (!isDeviceId(device)) return { error: "invalid", status: 400 } as const;
      prune();
      const sourceCount = [...pending.values(), ...sessions.values()].filter(record => record.ip === ip).length;
      if (sourceCount >= MAX_PENDING_PER_IP || pending.size + sessions.size >= MAX_PENDING_GLOBAL) {
        return { error: "rate_limit", status: 429 } as const;
      }
      const session = credential();
      const expiresAt = now() + TTL;
      sessions.set(session, { account, user, ip, device, expiresAt });
      return { session, account, expiresAt } as const;
    },
    poll(key: unknown) {
      const at = now();
      const challenge = typeof key === "string" ? pending.get(key) : undefined;
      if (!challenge || challenge.expiresAt <= at) {
        if (typeof key === "string") pending.delete(key);
        return { error: "expired", status: 410 } as const;
      }
      if (challenge.pollAfter > at) return { error: "rate_limit", status: 429 } as const;
      challenge.pollAfter = at + POLL_INTERVAL;
      if (!challenge.binding) return { pending: true } as const;
      pending.delete(key as string);
      const session = credential();
      sessions.set(session, challenge.binding);
      return { session, account: challenge.binding.account } as const;
    },
    session(token: string) {
      prune();
      return sessions.get(token);
    },
    reserve(token: string): "ok" | "invalid" | "in_flight" {
      prune();
      const binding = sessions.get(token);
      if (!binding) return "invalid";
      if (binding.inFlight) return "in_flight";
      binding.inFlight = true;
      binding.attempts = (binding.attempts ?? 0) + 1;
      return "ok";
    },
    release(token: string): void {
      prune();
      const binding = sessions.get(token);
      if (!binding) return;
      if ((binding.attempts ?? 0) >= MAX_SESSION_RETRY_ATTEMPTS) {
        sessions.delete(token);
        return;
      }
      binding.inFlight = false;
    },
    consume(token: string) {
      prune();
      return sessions.delete(token);
    },
  };
}

// Challenges and sessions are hashes that expire. `all` and one sorted set for each address count both kinds.
const clock = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local function admit(all, source)
  redis.call('ZREMRANGEBYSCORE', all, '-inf', now)
  redis.call('ZREMRANGEBYSCORE', source, '-inf', now)
  return redis.call('ZCARD', source) < ${MAX_PENDING_PER_IP} and redis.call('ZCARD', all) < ${MAX_PENDING_GLOBAL}
end
local function track(all, source, member, expires)
  redis.call('ZADD', all, expires, member)
  redis.call('ZADD', source, expires, member)
  redis.call('PEXPIRE', source, ${TTL * 2})
end
`;
// KEYS: all, source, challenge, code. ARGV: device, source key, code
const startScript = lua(`${clock}
if not admit(KEYS[1], KEYS[2]) then return 0 end
if redis.call('EXISTS', KEYS[4]) == 1 then return -1 end
local expires = now + ${TTL}
redis.call('HSET', KEYS[3], 'device', ARGV[1], 'source', ARGV[2], 'code', KEYS[4], 'pollAfter', now, 'expires', expires)
redis.call('PEXPIRE', KEYS[3], ${TTL})
redis.call('SET', KEYS[4], KEYS[3], 'PX', ${TTL})
track(KEYS[1], KEYS[2], KEYS[3], expires)
return expires`);
const approveScript = lua(`${clock}
local challenge = redis.call('GET', KEYS[1])
if not challenge or redis.call('EXISTS', challenge) == 0 or redis.call('HEXISTS', challenge, 'account') == 1 then return 0 end
redis.call('HSET', challenge, 'account', ARGV[1], 'user', ARGV[2], 'bound', now + ${TTL})
return 1`);
// KEYS: all, challenge, session
const pollScript = lua(`${clock}
local row = redis.call('HMGET', KEYS[2], 'pollAfter', 'account', 'user', 'device', 'source', 'code', 'bound')
if not row[1] then return {'expired'} end
if tonumber(row[1]) > now then return {'rate_limit'} end
redis.call('HSET', KEYS[2], 'pollAfter', now + ${POLL_INTERVAL})
if not row[2] then return {'pending'} end
redis.call('DEL', KEYS[2], row[6])
redis.call('ZREM', KEYS[1], KEYS[2])
redis.call('ZREM', row[5], KEYS[2])
redis.call('HSET', KEYS[3], 'account', row[2], 'user', row[3], 'device', row[4], 'source', row[5])
redis.call('PEXPIRE', KEYS[3], row[7] - now)
track(KEYS[1], row[5], KEYS[3], row[7])
return {'ok', row[2]}`);
// KEYS: all, source, session. ARGV: account, user, device
const issueScript = lua(`${clock}
if not admit(KEYS[1], KEYS[2]) then return 0 end
local expires = now + ${TTL}
redis.call('HSET', KEYS[3], 'account', ARGV[1], 'user', ARGV[2], 'device', ARGV[3], 'source', KEYS[2])
redis.call('PEXPIRE', KEYS[3], ${TTL})
track(KEYS[1], KEYS[2], KEYS[3], expires)
return expires`);
// A replica that dies during a request must not block the token until it expires.
const reserveScript = lua(`${clock}
if redis.call('EXISTS', KEYS[1]) == 0 then return 'invalid' end
if tonumber(redis.call('HGET', KEYS[1], 'busy') or '0') > now then return 'in_flight' end
redis.call('HSET', KEYS[1], 'busy', now + 60000)
redis.call('HINCRBY', KEYS[1], 'attempts', 1)
return 'ok'`);
// ARGV: 1 to remove the session in any case
const finishScript = lua(`
local row = redis.call('HMGET', KEYS[2], 'source', 'attempts')
if not row[1] then return 0 end
if ARGV[1] == '1' or tonumber(row[2] or '0') >= ${MAX_SESSION_RETRY_ATTEMPTS} then
  redis.call('ZREM', KEYS[1], KEYS[2])
  redis.call('ZREM', row[1], KEYS[2])
  return redis.call('DEL', KEYS[2])
end
redis.call('HDEL', KEYS[2], 'busy')
return 0`);

function sharedMachineSignIn({ link, window }: Cluster): MachineSignIn {
  const approvals = window("machine-approve", APPROVE_LIMIT_PER_ACCOUNT, APPROVE_WINDOW_MS);
  const all = link.key("machine", "all");
  const sourceKey = (ip: string) => link.key("machine", "ip", ip);
  const challengeKey = (poll: string) => link.key("machine", "poll", credentialKey(poll));
  const sessionKey = (token: string) => link.key("machine", "session", credentialKey(token));
  const codeKey = (code: string) => link.key("machine", "code", code);
  return {
    async start(device, ip) {
      if (!isDeviceId(device)) return { error: "invalid", status: 400 };
      const poll = credential();
      for (;;) {
        const userCode = newUserCode(), source = sourceKey(ip);
        const expiresAt = await link.script<number>(startScript, [all, source, challengeKey(poll), codeKey(userCode)], [device, source]);
        if (expiresAt === 0) return { error: "rate_limit", status: 429 };
        if (expiresAt > 0) return { poll, userCode, expiresAt, intervalMs: POLL_INTERVAL };
      }
    },
    async approve(code, account, user) {
      if (await approvals.take(account)) return "rate_limit";
      const normalized = code.trim().toUpperCase();
      if (!/^[0-9A-F]{10}$/.test(normalized)) return "invalid";
      if (!await link.script<number>(approveScript, [codeKey(normalized)], [account, user])) return "invalid";
    },
    async issueDirect(account, user, device, ip) {
      if (!isDeviceId(device)) return { error: "invalid", status: 400 };
      const session = credential();
      const expiresAt = await link.script<number>(issueScript, [all, sourceKey(ip), sessionKey(session)], [account, user, device]);
      return expiresAt ? { session, account, expiresAt } : { error: "rate_limit", status: 429 };
    },
    async poll(key) {
      if (typeof key !== "string") return { error: "expired", status: 410 };
      const session = credential();
      const [status, account] = await link.script<[string, string]>(pollScript, [all, challengeKey(key), sessionKey(session)]);
      if (status === "expired") return { error: status, status: 410 };
      if (status === "rate_limit") return { error: status, status: 429 };
      return status === "ok" ? { session, account } : { pending: true };
    },
    async session(token) {
      const [account, user, device] = await link.call<(string | null)[]>("HMGET", sessionKey(token), "account", "user", "device");
      if (account && user && device) return { account, user, device };
    },
    reserve: token => link.script<"ok" | "invalid" | "in_flight">(reserveScript, [sessionKey(token)]),
    async release(token) { await link.script(finishScript, [all, sessionKey(token)], ["0"]); },
    async consume(token) { return await link.script<number>(finishScript, [all, sessionKey(token)], ["1"]) === 1; },
  };
}
