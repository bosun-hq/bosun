// The fake side of #116, on a fake clock: what bosund will do with `limit_resume` (store resumeAt,
// probe at reset, continue on the same session or postpone, give up after three postponements) and
// what the account snapshot (BOS-303) will report. The fake data source owns the timelines; it hands
// this class the few hooks it needs to write into them.
import {
  type AccountSnapshot,
  type AttemptPause,
  type LimitSnapshot,
  type LimitSource,
  type LimitWindow,
  MAX_POSTPONES,
  type ReassignChoice,
  type ResumeTarget,
  runtimeShort,
  type ThreadLimit,
} from "../../src/data/limits";
import { continueReply, limitClockStart, seedAccounts, seedAttempts, seedThreadLimits, threadAccount } from "./limitFixtures";
import type { Machine, SubtaskItem, ThreadId, ThreadSummary, TimelineItem } from "../../src/data/types";

/** What the fake limits need from the fake data source. */
export type LimitHooks = {
  summaries(): ThreadSummary[];
  machines(): Machine[];
  push(thread: ThreadId, item: TimelineItem): void;
  subtask(thread: ThreadId, id: string): SubtaskItem | null;
  patchSubtask(thread: ThreadId, id: string, patch: Partial<SubtaskItem>): void;
  /** Starts the thread's next turn with this reply (queued messages follow when it ends). */
  continueRun(thread: ThreadId, reply: string): void;
  /** Sends the thread's queued messages (a thread that never paused, on an account that reset). */
  release(thread: ThreadId): void;
  /** The thread now runs elsewhere (换个运行时). */
  relocate(thread: ThreadId, machineId: string, runtime: AccountSnapshot["runtime"]): void;
};

export type FakeLimitOptions = {
  /** Where the fake clock starts (default: Wednesday 2026-11-25 16:40 local). */
  start?: number;
  /** The jitter added to resetAt (default 37 s; the contract allows 0–90 s). */
  jitterMs?: number;
};

const clock = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export class FakeLimits implements LimitSource {
  readonly canReassign = true;
  readonly canCancelAttempt = true;
  private listeners = new Set<(s: LimitSnapshot) => void>();
  private accounts: AccountSnapshot[];
  private threads: Record<ThreadId, ThreadLimit>;
  private attempts: Record<string, AttemptPause>;
  /** Thread → account, as bosund knows it from the thread's location. */
  private bound = new Map<ThreadId, string>();
  private readonly jitter: number;
  /** The fake clock: the real time that passed since the start, plus what tests added. */
  private readonly origin: number;
  private readonly startedAt = Date.now();
  private offset = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ids = 0;
  private snap: LimitSnapshot | null = null;

  constructor(
    private readonly hooks: LimitHooks,
    options: FakeLimitOptions = {},
  ) {
    this.origin = options.start ?? limitClockStart();
    this.jitter = options.jitterMs ?? 37_000;
    this.accounts = seedAccounts(this.origin);
    this.threads = seedThreadLimits(this.origin);
    this.attempts = seedAttempts(this.origin);
    this.arm();
  }

  // LimitSource

  now(): number {
    return this.origin + (Date.now() - this.startedAt) + this.offset;
  }

  snapshot(): LimitSnapshot {
    this.snap ??= {
      accounts: this.accounts,
      threads: { ...this.threads },
      attempts: { ...this.attempts },
      bindings: Object.fromEntries(
        this.hooks
          .summaries()
          .map((t) => [t.id, this.accountOf(t.id)] as const)
          .filter((e): e is readonly [string, string] => e[1] !== null),
      ),
    };
    return this.snap;
  }

  /** Which account each thread runs on (for A1 and for limits known ahead, #116 §6). */
  accountOf(thread: ThreadId): string | null {
    if (this.bound.has(thread)) return this.bound.get(thread)!;
    const t = this.hooks.summaries().find((s) => s.id === thread);
    return t ? threadAccount(t, this.accounts) : null;
  }

  async limitResume(thread: ThreadId, target: ResumeTarget, enabled: boolean): Promise<void> {
    this.tick();
    const rec = this.record(thread, target);
    if (!rec) return;
    rec.autoResume = enabled;
    rec.resumeAt = enabled && rec.resetAt !== null ? rec.resetAt + this.jitter : null;
    if (!enabled) {
      rec.attempts = 0;
      if ("run" in rec) rec.stopped = false;
    }
    this.changed();
    // A reset that already passed: continue now rather than wait for the timer.
    if (enabled) this.tick();
  }

  async retryNow(thread: ThreadId, target: ResumeTarget): Promise<boolean> {
    this.tick();
    const rec = this.record(thread, target);
    if (!rec) return false;
    if (this.blocking(rec.account)) return false;
    this.resume(thread, target);
    return true;
  }

  async reassign(thread: ThreadId, target: ResumeTarget, to: ReassignChoice, carry: boolean): Promise<void> {
    this.tick();
    if (!this.record(thread, target)) return;
    const account = this.accounts.find((a) => a.account === to.account);
    const machine = this.hooks.machines().find((m) => m.id === to.machineId);
    if (!account || account.limited || !machine || !account.machines.includes(machine.id)) return;
    const where = `${machine.name} · ${runtimeShort(account.runtime)}`;
    if ("attempt" in target) {
      const item = this.hooks.subtask(thread, target.attempt);
      if (!item) return;
      delete this.attempts[target.attempt];
      const path = item.target.split(" · ")[2];
      const from = item.target.split(" · ").slice(0, 2).join(" · ");
      this.hooks.patchSubtask(thread, target.attempt, {
        state: "running",
        target: [machine.name, runtimeShort(account.runtime), path].filter(Boolean).join(" · "),
        machineId: machine.id,
        body: carry ? "最近一步：读子会话摘要和已改文件的 diff，从那里接着做" : "最近一步：从头开始",
        note: `改派自 ${from} · 新的 attempt · ${clock(this.now())}`,
      });
    } else {
      delete this.threads[thread];
      this.bound.set(thread, account.account);
      this.hooks.relocate(thread, machine.id, account.runtime);
      this.hooks.push(thread, { kind: "limit_divider", id: this.nextId(), at: this.now(), text: `已换到 ${where}，接着做` });
      this.hooks.continueRun(thread, continueReply(thread));
    }
    this.changed();
  }

  async cancelAttempt(thread: ThreadId, attempt: string): Promise<void> {
    const item = this.hooks.subtask(thread, attempt);
    if (!item) return;
    delete this.attempts[attempt];
    this.hooks.patchSubtask(thread, attempt, { state: "cancelled", body: "你取消了这个子任务", note: `已取消 · ${clock(this.now())}` });
    this.changed();
  }

  subscribe(listener: (s: LimitSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Fake bosund

  /** A paused run holds the queue through the scheduled probe, even after the account resets. */
  canDispatch(thread: ThreadId): boolean {
    const account = this.accountOf(thread);
    return !this.threads[thread] && (!account || !this.blocking(account));
  }

  /** Reconcile the clock before a send. Sending to a ready, unscheduled run continues it first. */
  beforeSend(thread: ThreadId): void {
    this.tick();
    const rec = this.threads[thread];
    if (rec && !rec.autoResume && !this.blocking(rec.account)) this.resume(thread, { run: rec.run });
  }

  /** For tests and demos: move the fake clock; whatever came due runs, in order. */
  advance(ms: number): void {
    this.offset += ms;
    this.tick();
  }

  /** For tests and demos: an account runs out of a window (the weekly one behind a 5-hour reset). */
  exhaust(account: string, window: LimitWindow, resetAt: number): void {
    const a = this.accounts.find((x) => x.account === account);
    const w = a?.windows.find((x) => x.window === window);
    if (!a || !w) return;
    this.setAccount(account, { windows: a.windows.map((x) => (x === w ? { ...w, used: 1, resetAt } : x)) });
    this.changed();
  }

  // Internals

  private nextId(): string {
    return `lim-x${++this.ids}`;
  }

  private record(thread: ThreadId, target: ResumeTarget): ThreadLimit | AttemptPause | null {
    if ("run" in target) {
      const t = this.threads[thread];
      return t && t.run === target.run ? t : null;
    }
    const a = this.attempts[target.attempt];
    return a && a.thread === thread ? a : null;
  }

  /** The window that still blocks the account now (the latest to reset), or null. */
  private blocking(account: string): { window: LimitWindow; resetAt: number | null } | null {
    const a = this.accounts.find((x) => x.account === account);
    if (!a) return null;
    const out = a.windows.filter((w) => w.used >= 1).sort((x, y) => (y.resetAt ?? Infinity) - (x.resetAt ?? Infinity))[0];
    return out ? { window: out.window, resetAt: out.resetAt } : null;
  }

  private setAccount(account: string, patch: Partial<AccountSnapshot>): void {
    this.accounts = this.accounts.map((a) => {
      if (a.account !== account) return a;
      const next = { ...a, ...patch };
      const block = next.windows.filter((w) => w.used >= 1).sort((x, y) => (y.resetAt ?? Infinity) - (x.resetAt ?? Infinity))[0];
      return { ...next, limited: block ? { window: block.window, resetAt: block.resetAt } : null };
    });
  }

  /** Windows whose reset passed start over. Returns the accounts that are no longer limited. */
  private rollWindows(now: number): string[] {
    const freed: string[] = [];
    for (const a of this.accounts) {
      if (!a.windows.some((w) => w.resetAt !== null && w.resetAt <= now)) continue;
      const wasLimited = !!a.limited;
      const windows = a.windows.map((w) => {
        if (w.resetAt === null || w.resetAt > now) return w;
        let resetAt = w.resetAt;
        while (resetAt <= now) resetAt += w.lengthMin * 60_000;
        return { ...w, used: 0, resetAt, recovered: w.used };
      });
      this.setAccount(a.account, { windows });
      if (wasLimited && !this.accounts.find((x) => x.account === a.account)!.limited) freed.push(a.account);
    }
    return freed;
  }

  /** Runs what came due: resets, then the probes of scheduled continues. */
  private tick(): void {
    const now = this.now();
    const accounts = this.accounts;
    const freed = this.rollWindows(now);
    let changed = accounts !== this.accounts;
    for (const [thread, rec] of Object.entries(this.threads)) {
      if (!rec.autoResume || rec.resumeAt === null || rec.resumeAt > now) continue;
      changed = true;
      this.probe(thread, { run: rec.run }, rec);
    }
    for (const rec of Object.values(this.attempts)) {
      if (!rec.autoResume || rec.resumeAt === null || rec.resumeAt > now) continue;
      changed = true;
      this.probe(rec.thread, { attempt: rec.attempt }, rec);
    }
    // Threads that only queued behind their account's limit (never paused) send now.
    for (const s of this.hooks.summaries()) {
      const a = this.accountOf(s.id);
      if (a && freed.includes(a) && !this.threads[s.id]) this.hooks.release(s.id);
    }
    if (changed) this.changed();
    else this.arm();
  }

  /** At resumeAt: continue if the quota is back, else move resumeAt to the new reset (A4), at
   * most `MAX_POSTPONES` times; then stop and say so. */
  private probe(thread: ThreadId, target: ResumeTarget, rec: ThreadLimit | AttemptPause): void {
    const block = this.blocking(rec.account);
    if (!block) {
      this.resume(thread, target);
      return;
    }
    rec.attempts += 1;
    rec.window = block.window;
    rec.resetAt = block.resetAt;
    const stop = rec.attempts > MAX_POSTPONES || block.resetAt === null;
    if (stop) {
      rec.autoResume = false;
      rec.resumeAt = null;
      if ("run" in rec) rec.stopped = true;
    } else {
      rec.resumeAt = block.resetAt! + this.jitter;
    }
    if ("run" in rec) {
      const machineId = this.hooks.summaries().find((s) => s.id === thread)?.location.machineId ?? "";
      this.hooks.push(thread, {
        kind: "limit_notice",
        id: this.nextId(),
        run: rec.run,
        at: this.now(),
        machineId,
        variant: stop ? "stopped" : "postponed",
        failure: { class: "usage_limit", window: block.window, account: rec.account, resetAt: block.resetAt },
      });
    }
  }

  private resume(thread: ThreadId, target: ResumeTarget): void {
    if ("run" in target) {
      const rec = this.threads[thread];
      delete this.threads[thread];
      this.hooks.push(thread, { kind: "limit_divider", id: this.nextId(), at: rec?.resetAt ?? this.now() });
      this.hooks.continueRun(thread, continueReply(thread));
    } else {
      delete this.attempts[target.attempt];
      this.hooks.patchSubtask(thread, target.attempt, {
        state: "running",
        body: "最近一步：用量已重置，接着原会话继续",
        note: `${clock(this.now())} 自动继续 · 同一个子会话`,
      });
    }
    this.changed();
  }

  private changed(): void {
    this.snap = null;
    this.arm();
    const s = this.snapshot();
    for (const l of this.listeners) l(s);
  }

  /** One timer for the next thing due: a window's reset or a scheduled continue. */
  private arm(): void {
    clearTimeout(this.timer);
    const due = [
      ...this.accounts.flatMap((a) => a.windows.map((w) => w.resetAt)),
      ...Object.values(this.threads).map((t) => (t.autoResume ? t.resumeAt : null)),
      ...Object.values(this.attempts).map((t) => (t.autoResume ? t.resumeAt : null)),
    ].filter((t): t is number => t !== null);
    if (!due.length) return;
    const next = Math.min(...due) - this.now();
    // Timers are capped (setTimeout's 32-bit limit); a far reset re-arms on the way.
    this.timer = setTimeout(() => this.tick(), Math.min(Math.max(0, next) + 5, 2 ** 31 - 1));
  }
}
