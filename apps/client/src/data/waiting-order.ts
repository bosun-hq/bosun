// The order in which "下一个等你处理的事项" (its key and its ⌘K command) walks what waits for the user: approvals and questions
// first, then plan reviews, then everything else (secrets); inside a kind the oldest waiting first. Pressing it again goes to
// the next one and wraps at the end. When the list changed between two presses (a request was answered, a new one came) the
// walk goes on from the item after the one it showed last, found by its stable key, never from the top again.
//
// The walk only says which item is next: opening its thread and focusing its card is the view's, and nothing here (or there)
// answers, approves or sends anything. Pure TypeScript with no UI imports: the root `bun test` covers it (tests/client-shortcuts).

/** What a waiting entry needs for the walk: a stable key (`thread:<id>`, `task:<parent>:<item>`), what it waits for, and
 * since when (milliseconds since the epoch). */
export type WaitingEntry = { pendingKey: string; kind: string; since: number };

/** 0: approvals and questions (a subtask asking for a reply is a question); 1: plan reviews; 2: anything else. */
export function waitingRank(kind: string): number {
  if (kind === "approval" || kind === "question" || kind === "reply") return 0;
  if (kind === "plan") return 1;
  return 2;
}

/** Where an entry sits in the walk: by rank, then oldest first, then by key so equal times keep one order. */
type Place = { rank: number; since: number; key: string };

const placeOf = (entry: WaitingEntry): Place => ({ rank: waitingRank(entry.kind), since: entry.since, key: entry.pendingKey });

function compare(a: Place, b: Place): number {
  return a.rank - b.rank || a.since - b.since || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/** The entries in walk order. */
export function waitingOrder<T extends WaitingEntry>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => compare(placeOf(a), placeOf(b)));
}

/** What the walk remembers of the entry it showed last: its key, and its place when it was shown. */
export type WalkMark = Place;

export const markOf = (entry: WaitingEntry): WalkMark => placeOf(entry);

/**
 * The entry to show next. With no mark: the first in order. With a mark whose key is still listed: the one after it,
 * wrapping at the end (the same one when it is the only entry). With a mark that is no longer listed: the first entry
 * that comes after the mark's place, wrapping to the first. Undefined when nothing waits.
 */
export function nextWaiting<T extends WaitingEntry>(entries: readonly T[], mark: WalkMark | null): T | undefined {
  const ordered = waitingOrder(entries);
  if (ordered.length === 0) return undefined;
  if (!mark) return ordered[0];
  const at = ordered.findIndex((entry) => entry.pendingKey === mark.key);
  if (at >= 0) return ordered[(at + 1) % ordered.length];
  return ordered.find((entry) => compare(placeOf(entry), mark) > 0) ?? ordered[0];
}

/** The part of a timeline item that says whether it waits for the user. */
export type TimelineWaiting = { id: string; kind: string };

const waitingKindOf = (item: TimelineWaiting): string | undefined => {
  const { state, subagent } = item as { state?: unknown; subagent?: unknown };
  if (subagent) return undefined;
  if (item.kind === "approval" && state === "pending") return "approval";
  if (item.kind === "question" && state === "waiting") return "question";
  if (item.kind === "plan_review" && state === "waiting") return "plan";
  if (item.kind === "secret" && state === "waiting") return "secret";
  return undefined;
};

/** The card the walk puts the keyboard focus on in an opened thread: its most urgent waiting item (as `waitingRank` orders
 * kinds), the earliest in the timeline of that kind. A subagent's own cards are not the thread's to answer. */
export function firstWaitingItem(items: readonly TimelineWaiting[]): string | undefined {
  let best: { id: string; rank: number } | undefined;
  for (const item of items) {
    const kind = waitingKindOf(item);
    if (kind === undefined) continue;
    const rank = waitingRank(kind);
    if (!best || rank < best.rank) best = { id: item.id, rank };
  }
  return best?.id;
}
