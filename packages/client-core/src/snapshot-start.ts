import type { ReadPosition, RecordBody } from "@bosun/protocol";

/** Items that sit at their latest record in the timeline. All others sit at their first one. */
const movesWithLatest = (body: RecordBody): boolean =>
  body.kind === "thread_result" || (body.kind === "user_message" && body.status !== "pending" && body.status !== "waiting");

/**
 * A snapshot lists items by their first record. This puts them in timeline order: an item that moved with its latest
 * record goes behind everything that was finished before that record.
 */
export function orderSnapshotItems(items: readonly RecordBody[]): RecordBody[] {
  return items
    .map((body, index) => {
      const after = movesWithLatest(body) ? items.findLastIndex((other, i) => i > index && other.ts < body.ts) : -1;
      return after < 0 ? { body, at: index, moved: 0 } : { body, at: after, moved: body.ts };
    })
    .sort((a, b) => a.at - b.at || a.moved - b.moved)
    .map(entry => entry.body);
}

/**
 * The place of an item that is known from a snapshot only. A snapshot does not say which record an item came from, so
 * these places lie between the last two records of the closed epoch and keep the order of the items.
 */
export function snapshotItemPosition(end: ReadPosition, index: number, count: number): ReadPosition {
  return { epoch: end.epoch, seq: end.seq - 1 + (index + 1) / (count + 1) };
}

export const isSnapshotPosition = (pos: ReadPosition): boolean => !Number.isInteger(pos.seq);
