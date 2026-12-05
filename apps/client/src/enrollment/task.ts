import { cleanup, signal } from "nsh";
import { enrollmentProblem, type EnrollmentError } from "./adapter";
import { logEnrollmentError } from "./diagnostics";

/** One in-flight action per flow. Only the current action may publish UI state. */
export function enrollmentTask() {
  const busy = signal(false);
  const error = signal<EnrollmentError | null>(null);
  /** The wait the server asked for, with a `rate_limited` error; never a guess. */
  const retryAfter = signal<number | undefined>(undefined);
  /** The configured account host this build may not reach, with a `host_not_granted` error. */
  const host = signal<string | undefined>(undefined);
  let current: AbortController | undefined;
  let disposed = false;

  function cancel() {
    const operation = current;
    current = undefined;
    operation?.abort();
    busy.set(false);
    error.set(null);
    retryAfter.set(undefined);
    host.set(undefined);
  }

  cleanup(() => {
    disposed = true;
    cancel();
  });

  async function run(work: (signal: AbortSignal) => Promise<void>, failed?: (code: EnrollmentError) => void) {
    if (current || disposed) return;
    const operation = new AbortController();
    current = operation;
    busy.set(true);
    error.set(null);
    retryAfter.set(undefined);
    host.set(undefined);
    try {
      await work(operation.signal);
    } catch (cause) {
      if (current === operation) {
        logEnrollmentError("task", cause);
        const { code, afterMs, host: denied } = enrollmentProblem(cause);
        failed?.(code);
        retryAfter.set(afterMs);
        host.set(denied);
        error.set(code);
      }
    } finally {
      if (current === operation) {
        current = undefined;
        busy.set(false);
      }
    }
  }

  return { busy, error, retryAfter, host, cancel, run };
}
