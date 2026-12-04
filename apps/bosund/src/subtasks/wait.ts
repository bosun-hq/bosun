import { isTerminal } from "./index.ts";
import type { ParentAttempt, SubtaskJournal } from "./journal.ts";

const NEEDS_ACTION = new Set(["waiting_input", "waiting_approval", "pending_policy", "paused", "blocked_failed"]);
const settled = ({ state, lifecycle }: ParentAttempt) => lifecycle?.settled ?? (isTerminal(state) || NEEDS_ACTION.has(state));

export function waitForAttempts(
  journal: SubtaskJournal,
  attempts: readonly string[],
  wait: { until: "any" | "all"; timeoutSec?: number | undefined },
  signal: AbortSignal,
  runtimeTimeoutSec: number,
  readAttempt: (id: string) => ParentAttempt | null = attempt => journal.parent(attempt),
): Promise<{ rows: ParentAttempt[]; timedOut: boolean }> {
  const runtimeBudget = Number.isFinite(runtimeTimeoutSec) ? Math.max(0, runtimeTimeoutSec - 10) : 30;
  const budget = Math.min(wait.timeoutSec ?? 120, 600, runtimeBudget) * 1000;

  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const cleanup = () => {
      clearTimeout(timeout);
      unsubscribe?.();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const check = (expired: boolean) => {
      try {
        if (signal.aborted) return abort();
        const rows = attempts.map(attempt => {
          const row = readAttempt(attempt);
          if (!row) throw new Error("Task attempt missing");
          return row;
        });
        const ready = wait.until === "any" ? rows.some(settled) : rows.every(settled);
        if (!ready && !expired) return;
        cleanup();
        resolve({ rows, timedOut: !ready });
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    unsubscribe = journal.onParentChange(() => check(false));
    signal.addEventListener("abort", abort, { once: true });
    if (budget > 0) timeout = setTimeout(() => check(true), budget);
    check(budget === 0);
  });
}
