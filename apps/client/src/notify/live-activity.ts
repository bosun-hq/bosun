// Only the signed relay session should supply this module's roster and progress source.
import type { RunProgress } from "../data/progress";
import type { ActivitySnapshot } from "./activity-snapshot";

export type ActivityCounts = { running: number; waiting: number; approvals: number };

export function projectActivityCounts(progress: Iterable<RunProgress | null | undefined>): ActivityCounts {
  const counts = { running: 0, waiting: 0, approvals: 0 };
  for (const run of progress) {
    if (!run?.runId || !Number.isSafeInteger(run.startedAt) || run.startedAt <= 0 || run.endedAt !== undefined) continue;
    if (run.status === "running") counts.running++;
    if (run.status === "waiting") {
      counts.waiting++;
      if (run.waitingFor === "approval") counts.approvals++;
    }
  }
  return counts;
}

export type ActivityMembership = { account: string; device: string; writers: Readonly<Record<string, string>> };
export type ActivityTokens = { key: string; start?: string | null; update?: string | null };
type ActivityCommand =
  | { command: "configure"; value: ActivityMembership }
  | { command: "publish"; value: ActivitySnapshot }
  | { command: "privacy"; value: boolean }
  | { command: "tokens" }
  | { command: "notificationToken" }
  | { command: "reset" };
type ActivityModule = { execute(command: ActivityCommand): Promise<unknown> };

const token = (value: unknown): string | null =>
  typeof value === "string" && /^(?:[a-f0-9]{2}){1,256}$/.test(value) ? value : null;
// 32 bytes produce 43 base64url characters with two zero trailing bits.
const activityKey = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function iosLiveActivity(os: string, module: () => ActivityModule) {
  if (os !== "ios") return undefined;
  return {
    async configure(value: ActivityMembership): Promise<void> { await module().execute({ command: "configure", value }); },
    async publish(value: ActivitySnapshot): Promise<void> { await module().execute({ command: "publish", value }); },
    async privacy(value: boolean): Promise<void> { await module().execute({ command: "privacy", value }); },
    async notificationToken(): Promise<string | null> { return token(await module().execute({ command: "notificationToken" })); },
    async reset(): Promise<void> { await module().execute({ command: "reset" }); },
    async tokens(): Promise<ActivityTokens | null> {
      const result = await module().execute({ command: "tokens" });
      if (!result || typeof result !== "object" || !("key" in result) || typeof result.key !== "string" ||
          !activityKey.test(result.key)) return null;
      return {
        key: result.key,
        start: "start" in result ? token(result.start) : null,
        update: "update" in result ? token(result.update) : null,
      };
    },
  };
}

export type SignActivityKey = (key: string, issued: number) => { key: string; issued: number; expires: number; sig: string };
export type PushRegistrationResult = "registered" | "stale_push_key" | "unavailable";
export type PushRegistration = {
  v: 0;
  t: "push_register";
  notification: string | null;
  activity: (ReturnType<SignActivityKey> & { token: string }) | null;
  update: string | null;
};

const RENEW_BEFORE_MS = 15 * 60_000;

/** One producer per signed client session. Retrying a replacement reuses the exact full proof. */
export class ActivityRegistration {
  private last: PushRegistration | undefined;
  private lastIssued = -1;
  constructor(private readonly sign: SignActivityKey, private readonly now = Date.now) {}

  invalidateProof(): void { this.last = undefined; }

  replacement(notification: string | null, tokens: ActivityTokens | null): PushRegistration {
    const notificationToken = token(notification);
    const start = token(tokens?.start);
    if (!start || !tokens || !activityKey.test(tokens.key)) {
      this.last = undefined;
      return { v: 0, t: "push_register", notification: notificationToken, activity: null, update: null };
    }
    const candidate = token(tokens.update);
    const update = candidate !== start ? candidate : null;
    const now = this.now();
    const previous = this.last?.activity;
    if (previous?.key === tokens.key && previous.token === start &&
        this.last?.notification === notificationToken && this.last.update === update &&
        previous.expires - now > RENEW_BEFORE_MS) return this.last;
    const issued = Math.max(now, this.lastIssued + 1);
    const proof = this.sign(tokens.key, issued);
    this.lastIssued = issued;
    return this.last = {
      v: 0, t: "push_register", notification: notificationToken, activity: { ...proof, token: start }, update,
    };
  }
}
