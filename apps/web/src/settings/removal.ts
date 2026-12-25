import type { DeviceRemovalOutcome } from "@bosun/client-core";

/** What a row shows while its device is being removed, or after that did not finish. */
export type RemovalState = { state: "pending" } | { state: "failed"; text: string; retry: boolean };

export const NOT_CONFIRMED = "还没有确认是否移除，请重试。";

/**
 * Runs one removal. A finished one keeps saying 正在移除… until the signed device list shows it, and stops saying so after `waitMs`.
 */
export async function runRemoval(input: {
  remove: () => Promise<DeviceRemovalOutcome>;
  set: (state: RemovalState) => void;
  current: () => RemovalState | undefined;
  waitMs?: number;
}): Promise<void> {
  input.set({ state: "pending" });
  let outcome: DeviceRemovalOutcome;
  try {
    outcome = await input.remove();
  } catch {
    outcome = { kind: "uncertain" };
  }
  if (outcome.kind === "refused") return input.set({ state: "failed", text: outcome.text, retry: outcome.retry });
  if (outcome.kind === "uncertain") return input.set({ state: "failed", text: NOT_CONFIRMED, retry: true });
  const waiting: RemovalState = { state: "pending" };
  input.set(waiting);
  setTimeout(() => {
    if (input.current() === waiting) input.set({ state: "failed", text: NOT_CONFIRMED, retry: true });
  }, input.waitMs ?? 30_000);
}
