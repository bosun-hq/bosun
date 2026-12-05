// Unread results from the signed read position (protocol §6 `readUpTo`, which merges by max and never moves backwards).
// A thread has a new result when its latest completed assistant message sits past the verified read position of the
// account; seeing that message in the open thread moves the position. Because the position is thread metadata, a
// result read on one device is read on all of them. Pure and free of UI imports: tests/client-thread-actions covers it.
import { compareReadPosition, type ReadPosition } from "@bosun/protocol";

export type { ReadPosition };

const later = (a: ReadPosition | undefined, b: ReadPosition | undefined): ReadPosition | undefined =>
  !a ? b : !b ? a : compareReadPosition(a, b) >= 0 ? a : b;

/** Whether the row of a thread shows 新结果. Imported history and a read-only thread never do: nothing new is produced
 * there for this person to read. The open thread never does either: its result is on screen. A thread with no read
 * position at all has not been read on any device yet: its latest result is new when the thread changed after `since`,
 * the moment this device began tracking unread results, so history from before that does not light up at once. */
export function hasNewResult(input: {
  resultAt: ReadPosition | undefined; readUpTo: ReadPosition | undefined; open: boolean; imported: boolean; readOnly: boolean;
  /** With `updatedAt`, limits a never-read thread to results after this time (ms). Absent: every never-read result is new. */
  since?: number; updatedAt?: number;
}): boolean {
  if (!input.resultAt || input.open || input.imported || input.readOnly) return false;
  if (input.readUpTo) return compareReadPosition(input.resultAt, input.readUpTo) > 0;
  return input.since === undefined || (input.updatedAt ?? 0) > input.since;
}

/** The read position to sign now, or null for none. The person has seen the latest result (`seen`); the position goes
 * forward only (past what the account shows and past what this client already sent for the thread), so one viewing of
 * one result signs at most one edit, and an older result never pulls the position back. */
export function readEdit(input: {
  seen: boolean; resultAt: ReadPosition | undefined; readUpTo: ReadPosition | undefined; sent: ReadPosition | undefined;
}): ReadPosition | null {
  if (!input.seen || !input.resultAt) return null;
  const known = later(input.readUpTo, input.sent);
  return !known || compareReadPosition(input.resultAt, known) > 0 ? { epoch: input.resultAt.epoch, seq: input.resultAt.seq } : null;
}

/** Whether the person is looking at the end of the open thread: the app is in front, the thread view shows it, and the
 * list's last row is in view with nothing newer left to page in. */
export function seesLatest(input: {
  active: boolean; threadView: boolean; loaded: boolean; hasNewer: boolean; lastVisible: number; rowCount: number;
}): boolean {
  return input.active && input.threadView && input.loaded && !input.hasNewer && input.rowCount > 0 && input.lastVisible >= input.rowCount - 1;
}

/** The 已读至此 marker of the open thread: the position the account had when the thread was opened, and only while
 * something newer follows it (a marker under the last result says nothing). */
export function markerPosition(openedAt: ReadPosition | undefined, resultAt: ReadPosition | undefined): ReadPosition | undefined {
  return openedAt && resultAt && compareReadPosition(resultAt, openedAt) > 0 ? openedAt : undefined;
}
