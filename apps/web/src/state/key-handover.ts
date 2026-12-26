import { useCallback, useEffect, useRef, useState } from "react";
import { AccountHttpError, isNoSponsorError } from "@bosun/client-core";

export const HANDOVER_POLL_MS = 5_000;
const SLOW_MS = 15_000;
/** A current device hands the keys over sooner. One with an earlier version waits for its person to compare the digits. */
const CODE_MS = 4_000;
/** After a try that failed. The account service takes five an hour. */
const RETRY_MS = [10_000, 60_000, 5 * 60_000] as const;

/** Asks the account's own devices for its keys, after signing in to it. */
export interface KeyHandover {
  /** Whether one of them is there. */
  online(): Promise<boolean>;
  /** Resolves once this device is in the account. */
  join(signal: AbortSignal, onCode: (code: string) => void): Promise<void>;
}

/**
 * `checking` until the first answer, `waiting` while none of the account's devices is there, `joining`
 * while one hands over the keys, `retrying` after that failed, `limited` if the account service takes no more tries
 * for now, and `expired` once the sign-in ended.
 */
export type HandoverState = "checking" | "waiting" | "joining" | "retrying" | "limited" | "expired";

const ended = (err: unknown) =>
  (err instanceof AccountHttpError && err.status === 401) || (err as { code?: string } | null)?.code === "account_changed";

/** Runs by itself until the device is in. `account` starts it over when it changes; null stops it. */
export function useKeyHandover(account: string | null, handover: KeyHandover): { state: HandoverState; code: string | null; retry: () => void } {
  const [state, setState] = useState<HandoverState>("checking");
  const [code, setCode] = useState<string | null>(null);
  const latest = useRef(handover);
  latest.current = handover;
  const wake = useRef<(() => void) | null>(null);

  useEffect(() => {
    setState("checking");
    setCode(null);
    if (account === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    const pause = (ms: number) =>
      new Promise<void>(resolve => {
        const done = () => {
          window.clearTimeout(timer);
          wake.current = null;
          resolve();
        };
        const timer = window.setTimeout(done, ms);
        wake.current = done;
      });
    const run = async () => {
      let failures = 0;
      while (!signal.aborted) {
        try {
          const online = await latest.current.online();
          if (signal.aborted) return;
          if (online) {
            setState("joining");
            // Nobody took it: the device that was there is asleep, for example.
            const slow = window.setTimeout(() => !signal.aborted && setState("waiting"), SLOW_MS);
            let showCode: number | undefined;
            try {
              await latest.current.join(signal, digits => {
                window.clearTimeout(showCode);
                showCode = window.setTimeout(() => !signal.aborted && setCode(digits), CODE_MS);
              });
            } finally {
              window.clearTimeout(slow);
              window.clearTimeout(showCode);
              if (!signal.aborted) setCode(null);
            }
            return;
          }
          setState("waiting");
          await pause(HANDOVER_POLL_MS);
        } catch (err) {
          if (signal.aborted) return;
          if (ended(err)) return setState("expired");
          if (isNoSponsorError(err)) {
            setState("waiting");
            await pause(HANDOVER_POLL_MS);
            continue;
          }
          const limited = err instanceof AccountHttpError && err.status === 429;
          setState(limited ? "limited" : "retrying");
          if (limited) failures = RETRY_MS.length;
          const after = err instanceof AccountHttpError ? (err.retryAfterSeconds ?? 0) * 1_000 : 0;
          await pause(Math.max(after, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!));
        }
      }
    };
    void run();
    return () => {
      controller.abort();
      wake.current?.();
    };
  }, [account]);

  return { state, code, retry: useCallback(() => wake.current?.(), []) };
}
