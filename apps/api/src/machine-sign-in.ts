import { isDeviceId } from "@bosun/identity";
import { b64u } from "@bosun/protocol";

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

const credential = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

export function machineSignIn(now: () => number) {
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
        userCode = Array.from(crypto.getRandomValues(new Uint8Array(5)), byte => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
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
