import type { DeviceRemovalOutcome } from "@bosun/client-core";

/** What a row shows while its device is being removed, or after that did not finish. */
export type RemovalState = { state: "pending" } | { state: "failed"; text: string; retry: boolean };

export const NOT_CONFIRMED = "还没有确认是否移除，请重试。";

/**
 * Runs one removal. A finished one keeps saying 正在移除… until the signed device list shows it. After `waitMs` it stops saying so,
 * also while the removal itself still has no answer.
 */
export async function runRemoval(input: {
  remove: () => Promise<DeviceRemovalOutcome>;
  set: (state: RemovalState) => void;
  current: () => RemovalState | undefined;
  waitMs?: number;
}): Promise<void> {
  const waiting: RemovalState = { state: "pending" };
  input.set(waiting);
  const failed = (text: string, retry: boolean) => {
    clearTimeout(timer);
    // Asked again meanwhile: that press says what comes of it.
    if (input.current() === waiting || input.current() === late) input.set({ state: "failed", text, retry });
  };
  const late: RemovalState = { state: "failed", text: NOT_CONFIRMED, retry: true };
  const timer = setTimeout(() => {
    if (input.current() === waiting) input.set(late);
  }, input.waitMs ?? 30_000);
  let outcome: DeviceRemovalOutcome;
  try {
    outcome = await input.remove();
  } catch {
    outcome = { kind: "uncertain" };
  }
  if (outcome.kind === "refused") failed(outcome.text, outcome.retry);
  if (outcome.kind === "uncertain") failed(NOT_CONFIRMED, true);
}
