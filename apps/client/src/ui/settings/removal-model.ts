// What the account page says about removing a device, shared by the desktop page and the phone's. Pure: no signals, no native modules.
import { lostText, removalFailureLine, stillListedText, type RemovalOutcome } from "../../enrollment/removal-outcome";

/** What a row shows while its removal runs or after it did not finish. `retry`: asking again can succeed (false for a fork). */
export type RemovalState = { state: "pending" } | { state: "failed"; text: string; retry: boolean };

/** Shown on the row while the removal is in flight and until the signed list says it is done. */
export const REMOVING = "正在移除…";

/** How long a finished removal waits for the verified roster before the row says it is not confirmed. */
export const ROSTER_WAIT_MS = 30_000;

/** The state a row takes from an outcome: a finished revoke keeps 正在移除… until the roster catches up. */
export function removalStateOf(outcome: RemovalOutcome): RemovalState {
  if (outcome.kind === "done") return { state: "pending" };
  return { state: "failed", text: removalFailureLine(outcome), retry: outcome.kind === "uncertain" || outcome.retry };
}

/** What a removal that throws instead of answering is: not success, and not known to have failed. */
export const UNANSWERED: RemovalOutcome = { kind: "uncertain", text: lostText };

/** What a row says when the revoke finished but the verified roster never listed it: never a stuck 正在移除…, never success. */
export const STILL_LISTED: RemovalState = { state: "failed", text: removalFailureLine({ kind: "uncertain", text: stillListedText }), retry: true };

/** The state a row may show: only while the verified roster still lists the device. Once it lists it removed, the row is 已移除. */
export const visibleRemoval = (device: { removed?: string | undefined }, state: RemovalState | undefined): RemovalState | undefined =>
  device.removed ? undefined : state;

/** The removal state of every device the page has asked about. It lives above the page so leaving and coming back keeps a warning. */
export interface RemovalTracker {
  of(device: string): RemovalState | undefined;
  /** Runs one removal through `remove` and tracks it. */
  run(device: { id: string }, remove: (device: { id: string }) => Promise<RemovalOutcome>): Promise<void>;
}

/**
 * One removal, step by step: 正在移除… from the start, then what it came to. A finished revoke waits `waitMs` for the verified roster; if
 * the row still shows that same pending state then (nothing newer replaced it), it becomes 未确认 with a retry rather than staying stuck.
 */
export async function runRemoval(input: {
  remove: () => Promise<RemovalOutcome>;
  set: (state: RemovalState) => void;
  current: () => RemovalState | undefined;
  schedule: (fn: () => void, ms: number) => void;
  waitMs?: number;
}): Promise<void> {
  input.set({ state: "pending" });
  let outcome: RemovalOutcome;
  try { outcome = await input.remove(); } catch { outcome = UNANSWERED; }
  const next = removalStateOf(outcome);
  input.set(next);
  if (next.state === "pending") input.schedule(() => { if (input.current() === next) input.set(STILL_LISTED); }, input.waitMs ?? ROSTER_WAIT_MS);
}

/**
 * The consequences the confirmation lists, as the board has them (Desktop-Settings-Account 移除 demo-linux?). The third line is about the
 * threads the device wrote, which only a machine does (§5.13: they stop at the cutoff and become read-only). With a verified count it is
 * the board's line; a machine without one still says it, in the same words without the number; a client device writes none.
 */
export function removalLines(device: { name: string; kind: "client" | "machine"; writtenThreads?: number | undefined }): string[] {
  const threads = device.writtenThreads !== undefined ? `它写入的 ${device.writtenThreads} 个线程将变为只读`
    : device.kind === "machine" ? "它写入的线程将变为只读" : undefined;
  return [
    `${device.name} 将立即断开，之后的新内容它无法解密`,
    "它已经下载的旧内容不会被重新加密",
    ...(threads ? [threads] : []),
    "相关会话密钥会自动轮换",
  ];
}
