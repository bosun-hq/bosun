import { isDeviceId } from "@bosun/identity";
import { b64u } from "@bosun/protocol";

const TTL = 300_000;
const POLL_INTERVAL = 2_000;
const MAX_PENDING = 256;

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
}

const credential = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

export function machineSignIn(now: () => number) {
  const pending = new Map<string, Challenge>();
  const sessions = new Map<string, MachineBinding>();
  let attempts = 0;
  let resetAt = 0;

  function prune() {
    const at = now();
    for (const [key, challenge] of pending) if (challenge.expiresAt <= at) pending.delete(key);
    for (const [key, binding] of sessions) if (binding.expiresAt <= at) sessions.delete(key);
  }

  return {
    start(device: unknown, ip: string) {
      if (!isDeviceId(device)) return { error: "invalid", status: 400 } as const;
      prune();
      const sourceCount = [...pending.values(), ...sessions.values()].filter(record => record.ip === ip).length;
      if (sourceCount >= 10 || pending.size + sessions.size >= MAX_PENDING) return { error: "rate_limit", status: 429 } as const;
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
      if (at >= resetAt) {
        resetAt = at + 60_000;
        attempts = 0;
      }
      if (++attempts > 60) return "rate_limit";
      prune();
      const normalized = code.trim().toUpperCase();
      if (!/^[0-9A-F]{10}$/.test(normalized)) return "invalid";
      const challenge = Array.from(pending.values()).find(candidate => candidate.userCode === normalized);
      if (!challenge || challenge.binding) return "invalid";
      challenge.binding = { account, user, ip: challenge.ip, device: challenge.device, expiresAt: at + TTL };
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
    consume(token: string) {
      prune();
      return sessions.delete(token);
    },
  };
}
