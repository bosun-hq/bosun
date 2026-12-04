// Holds a row of the thread's list where it is while something changes its size (#302). The list is bottom-aligned and follows
// its end, so a run that opens, a card that settles or a step that arrives above or below a row can move it on screen: the line
// the reader pressed slides away from the pointer, a decision button slides under it. `holdAnchor` measures the row's place
// before the change and, once the change has settled, scrolls the list by the difference, in one jump that is not animated.
//   - It does not fight the reader: if the reader scrolled meanwhile (`userScrolls` moved) the reader's position stands, and
//     the result says so (`cancelled`). nsh reports a wheel (`onWheel`) and a touch drag (`onScrollDragStart`); a scrollbar drag
//     and keyboard paging are not reported, so those two are not told apart from the change and the hold may undo them.
//   - It holds the row, not the end: a thread that was following its end stops following it. Where there is nothing to scroll
//     into it cannot hold: a thread shorter than its window lays its rows from the bottom (so a run that opens moves its own
//     line up by the growth), and a run shut at the very end of a thread has nothing below it.
//   - Every row `TimelineRow` draws is registered (`timeline-row:<id>`), and the phone's own cards (`mobileCard`) are registered by
//     `ThreadTimeline` under the same name, so a card is measurable on both shells. A row that is not mounted or not measured
//     (scrolled out, torn down) falls back to the viewport's own start, which keeps every row above the change.
//   - Holds on one list run one after the other (a second press waits for the first to settle, so it never measures a row that
//     the first change is still moving), and a hold gives up if the list or the thread changed while it waited.
//   - `holdFor` chooses the row: the first pending approval card in view when there is one (a decision button must not slide
//     under a resting pointer; other pending cards in view can move), else the row asked for. `watchPending` holds that card
//     against changes that no press made (a failed run above it opening by itself, a run above it gaining steps); it never
//     polls and never scrolls a list that moved since the card's place was noted (see below).
// It is the same code for the run line and the card: pass the row's id. The press guard of an approval card is another matter
// (it delays a press); this only keeps the card still.
import { cleanup, effect, untracked, type ListRef } from "nsh";
import type { TimelineItem } from "../data/types";
import { frameOf } from "./measure";

export type AnchorHost = {
  /** The thread's list, while one is shown. */
  list: () => ListRef | undefined;
  /** The row's index among the list's rows, or -1. */
  indexOf: (rowId: string) => number;
  /** Counts the reader's own scrolling (a wheel or a drag); it only has to change when the reader scrolls. */
  userScrolls: () => number;
  /** Which thread the list shows: a hold gives up when it changes. */
  thread: () => string | null;
};

/** `held`: the row is back (or did not need to be). `cancelled`: the reader scrolled, or the list or thread changed first.
 * `skipped`: the row could not be measured and nothing was done. */
export type HoldResult = "held" | "cancelled" | "skipped";

/** Frames the list needs to lay a change out and finish its own autoscroll to the end. */
const SETTLE_FRAMES = 3;
/** How long a native answer (a measure, a frame) is waited for: a window that is hidden pauses frames, and a view torn down may
 * never answer. A hold never blocks the reader's action behind a measurement: past this it runs the change and lets go. */
export const NATIVE_MS = 400;
const TIMED_OUT = Symbol("timed out");
const within = <T,>(work: Promise<T>): Promise<T | typeof TIMED_OUT> => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(TIMED_OUT), NATIVE_MS);
  work.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(TIMED_OUT); });
});
const frames = (count: number) => within(new Promise<void>((resolve) => {
  const next = (left: number) => requestAnimationFrame(() => left <= 1 ? resolve() : next(left - 1));
  next(count);
}));

/** One queue per list: holds run one after the other. */
const queues = new WeakMap<object, Promise<unknown>>();

/** Runs `change` and keeps the row `rowId` where it was on screen. Resolves once the row is back (or could not be held). The change
 * always runs, once, and never waits longer than `NATIVE_MS` for any one native answer before it. */
export async function holdAnchor(host: AnchorHost, rowId: string, change: () => void): Promise<HoldResult> {
  const first = host.list();
  if (!first) {
    change();
    return "skipped";
  }
  const before = queues.get(first) ?? Promise.resolve();
  let done: () => void = () => {};
  queues.set(first, before.then(() => new Promise<void>((resolve) => { done = resolve; })));
  try {
    await within(before);
    const thread = host.thread();
    const list = host.list();
    const index = host.indexOf(rowId);
    if (list !== first || index < 0) {
      change();
      return "skipped";
    }
    const name = `timeline-row:${rowId}`;
    // Both questions go out together: the press waits for the slower of the two, not their sum.
    const [row, box] = await Promise.all([within(frameOf(name)), within(list.measure())]);
    const start = row === null ? await within(list.measureScrollPosition()) : null;
    const scrolls = host.userScrolls();
    change();
    if (row === TIMED_OUT || box === TIMED_OUT || start === TIMED_OUT || !box || (!row && !start)) return "skipped";
    // The row's distance from the viewport's start before the change.
    const inView = row ? row.y - box.pagePosition.y : 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      await frames(attempt === 0 ? SETTLE_FRAMES : SETTLE_FRAMES * 2);
      // The reader's own scrolling wins, and another thread's list is not ours to move.
      if (host.userScrolls() !== scrolls || host.list() !== list || host.thread() !== thread) return "cancelled";
      if (row) {
        const now = await within(frameOf(name));
        if (!now || now === TIMED_OUT) return "skipped";
        if (Math.abs(now.y - row.y) >= 1) list.scrollToIndex({ index: host.indexOf(rowId), viewOffset: inView, animated: false });
      } else if (start && attempt === 0) {
        list.scrollToIndex({ index: start.index, viewOffset: -start.offset, animated: false });
      }
    }
    return "held";
  } finally {
    done();
  }
}

/** What a hold needs of the store. */
export type HoldStore = {
  timeline: { ref: ListRef | undefined };
  displayItems: () => readonly TimelineItem[];
  userScrolls: () => number;
  /** Ticks on every scroll event of the list, the reader's or the app's own. */
  scrollTick: () => number;
  loadedId: () => string | null;
  viewport: () => { first: number; last: number };
};

const hostOf = (store: HoldStore): AnchorHost => ({
  list: () => store.timeline.ref,
  indexOf: (id) => store.displayItems().findIndex((item) => item.id === id),
  userScrolls: store.userScrolls,
  thread: () => store.loadedId() ?? null,
});

/** A decision waiting on the reader. */
const pending = (item: TimelineItem) => item.kind === "approval" && item.state === "pending";

/** The first pending card that is in view now. When several are, only this one is held: the others can move. */
function cardInView(store: HoldStore): string | undefined {
  const { first, last } = store.viewport();
  return store.displayItems().find((item, index) => index >= first && index <= last && pending(item))?.id;
}

/** The store's side of it: holds the row `rowId` of the open thread's list while `change` runs. */
export const holdRow = (store: HoldStore, rowId: string, change: () => void): Promise<HoldResult> => holdAnchor(hostOf(store), rowId, change);

/** Holds the pending approval card in view while `change` runs, else the row `rowId` (the run line the reader pressed). */
export function holdFor(store: HoldStore, rowId: string, change: () => void): Promise<HoldResult> {
  const guard = guards.get(store);
  guard?.pause();
  return holdAnchor(hostOf(store), cardInView(store) ?? rowId, change).finally(() => guard?.resume());
}

type Guard = { pause: () => void; resume: () => void };
const guards = new WeakMap<HoldStore, Guard>();
/** How long the list is still before the card's place is noted. */
const IDLE_MS = 150;

type Spot = { index: number; offset: number };
const sameSpot = (a: Spot, b: Spot) => a.index === b.index && Math.abs(a.offset - b.offset) < 1;

/**
 * Keeps a pending approval card still against changes nobody pressed for: a run above it that opens by itself because a call
 * failed, a run above it that gains steps. There is no polling. The card's place is noted (with where the list is scrolled) once
 * the list has been still for `IDLE_MS`, after any scroll event, viewable change or hold; when the thread's rows change, the card
 * is scrolled back by the difference after the change has settled, and ONLY if the list is still scrolled where it was when
 * the place was noted. A list that moved since (the reader's wheel, drag, momentum, scrollbar or keyboard; the app's own jump to
 * a search hit; the list following its end as a row arrives below) is nobody's to undo. Call it in the component that holds the list.
 */
export function watchPending(store: HoldStore) {
  const host = hostOf(store);
  // `above`: the rows from the top of the thread to the card, as they were: a change that touches none of them cannot have moved it.
  let spot: { id: string; y: number; scroll: Spot; above: readonly TimelineItem[] } | undefined;
  let epoch = 0;
  let paused = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const note = async () => {
    timer = undefined;
    if (paused || disposed) return;
    const mine = epoch;
    const id = cardInView(store);
    const list = host.list();
    if (!id || !list) {
      spot = undefined;
      return;
    }
    const items = store.displayItems();
    const above = items.slice(0, items.findIndex((item) => item.id === id) + 1);
    const frame = await within(frameOf(`timeline-row:${id}`));
    const scroll = await within(list.measureScrollPosition());
    // Something happened while the measure was out (a hold, a settle, a scroll): its answer is not a quiet "before".
    if (mine !== epoch || paused || disposed || !frame || !scroll || frame === TIMED_OUT || scroll === TIMED_OUT) return;
    spot = { id, y: frame.y, scroll, above };
  };
  const later = () => {
    if (disposed) return;
    epoch++;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => void note(), IDLE_MS);
  };
  const settle = async () => {
    const was = spot;
    const list = host.list();
    if (!was || !list || paused || disposed) return;
    // The card that was decided is a receipt now: nothing to hold. A change that touches no row at or above it cannot have moved it.
    const items = store.displayItems();
    const at = items.findIndex((item) => item.id === was.id);
    const card = items[at];
    if (!card || !pending(card)) {
      spot = undefined;
      return;
    }
    if (at === was.above.length - 1 && was.above.every((item, index) => items[index] === item)) return;
    const thread = host.thread();
    const scrolls = host.userScrolls();
    paused++;
    epoch++;
    try {
      let expected: Spot = was.scroll;
      for (let attempt = 0; attempt < 2; attempt++) {
        await frames(attempt === 0 ? SETTLE_FRAMES : SETTLE_FRAMES * 2);
        if (disposed || host.userScrolls() !== scrolls || host.list() !== list || host.thread() !== thread) return;
        const box = await within(list.measure());
        const scroll = await within(list.measureScrollPosition());
        const now = await within(frameOf(`timeline-row:${was.id}`));
        const index = host.indexOf(was.id);
        // The list moved on its own account (or nothing answered): leave it where it is.
        if (!box || !scroll || !now || box === TIMED_OUT || scroll === TIMED_OUT || now === TIMED_OUT || index < 0 || !sameSpot(scroll, expected)) return;
        if (Math.abs(now.y - was.y) < 1) continue;
        // One await sits between the look at the list and this jump; the next scroll event notes the place afresh.
        if (host.userScrolls() !== scrolls) return;
        list.scrollToIndex({ index, viewOffset: was.y - box.pagePosition.y, animated: false });
        // What the list shows after our own jump is where it is meant to stay for the second look.
        await frames(1);
        const after = await within(list.measureScrollPosition());
        if (after !== TIMED_OUT && after) expected = after;
      }
    } finally {
      paused--;
      spot = undefined;
      later();
    }
  };
  const mine: Guard = { pause: () => { epoch++; paused++; }, resume: () => { paused = Math.max(0, paused - 1); later(); } };
  guards.set(store, mine);
  // The list was scrolled, or rows came into or left view: note the card's place once it is still.
  effect(() => {
    store.scrollTick();
    store.viewport();
    later();
  });
  // Rows changed (an item arrived, a call failed and its run opened by itself, a run gained a step): the card may have moved.
  effect(() => {
    store.displayItems();
    void untracked(settle);
  });
  cleanup(() => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    if (guards.get(store) === mine) guards.delete(store);
  });
}
