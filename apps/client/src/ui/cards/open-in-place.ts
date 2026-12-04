// Opening the 配置警告 group without moving the row that was pressed (ui/cards/WarningGroup.tsx). No nsh import: what it needs from the
// timeline's List and from the layout comes in as `Place`, so tests/client-threads/open-in-place.test.ts drives it with fakes.
// This is its own small restore: once the shared hold-anchor helper of the long-tool-runs work exists (apps/client/src/ui/hold-anchor.ts),
// it should move onto it (whichever lands first owns the helper).

/** The timeline stays at its end while it is within this many points of it (the List's `autoscrollToBottomThreshold`) and its content grows. */
export const FOLLOW_END = 40;
/** The List's bottom padding (ThreadView, mobile/ThreadTimeline). */
export const LIST_PADDING = 12;
/** The row is put back when it ended up farther than this from where it was. */
export const TOLERANCE = 1.5;
/** A group that is still opening after this long can be tapped again, whatever became of the first tap. */
export const LOCK_MS = 1000;

type Frame = { pagePosition: { y: number }; bounds: { size: { height: number } } };

export type Place = {
  /** The group is open now (read when the tap is handled). */
  open: () => boolean;
  /** Opens a closed group and closes an open one. */
  toggle: () => void;
  /** The timeline's List while one is shown. */
  list: { measure: () => Promise<Frame | null | undefined>; scrollToIndex: (options: { index: number; viewPosition: number; viewOffset: number; animated: boolean }) => void } | undefined;
  /** Whether that List is still the one shown. */
  current: (list: object) => boolean;
  /** The id of the timeline's last row. */
  last: () => string | undefined;
  /** Where a timeline row (by item id) is in the window; null when it is not laid out. */
  frameOfRow: (id: string) => Promise<{ y: number; height: number } | null>;
  /** The pressed row's own view. */
  row: () => { measure: () => Promise<Frame | null | undefined> } | undefined;
  /** The item's index among the timeline's rows now. */
  index: () => number;
  /** Runs `next` once the frame after this one has been laid out. */
  afterLayout: (next: () => void) => void;
};

/** Groups being opened: a second tap on one that is still being opened does nothing (one tap, one change). */
const opening = new Set<string>();

/**
 * Opens or closes the group. A closed group opens with the timeline left alone unless it is following its end (the last row ends
 * within the follow distance of the viewport's end): then the content growing below would carry the row up, and a tall card would
 * leave it at the top edge or out of view. In that case, once the rows are laid out, the row is looked for where it stood (its
 * distance from the viewport's top before the change) and, if it is anywhere else, its item is put back so that it is there
 * (the index is looked up at that moment). The restore is defensive: headless nothing follows the end, and in a real macOS window
 * it is what keeps the row in place; the iPhone's native List has not been checked.
 *
 * The lock on the group is always let go: when the work ends, however it ends, and after LOCK_MS in any case.
 */
export function toggleInPlace(id: string, place: Place): void {
  if (opening.has(id)) return;
  const list = place.list;
  if (!list || place.open()) { place.toggle(); return; }
  opening.add(id);
  const timer = setTimeout(() => opening.delete(id), LOCK_MS);
  void (async () => {
    let toggled = false;
    const toggle = () => {
      if (toggled) return;
      place.toggle();
      toggled = true;
    };
    try {
      const last = place.last();
      const [item, end, view, row] = await Promise.all([
        place.frameOfRow(id), last ? place.frameOfRow(last) : null, list.measure(), place.row()?.measure()]);
      toggle();
      const following = !!(item && end && view && row && end.y + end.height + LIST_PADDING - (view.pagePosition.y + view.bounds.size.height) <= FOLLOW_END);
      if (!following) return;
      // Where the row and its item stood below the top of the viewport.
      const rowBelow = row!.pagePosition.y - view!.pagePosition.y;
      const itemBelow = item!.y - view!.pagePosition.y;
      // Two frames: the rows are laid out in the first, and the list has followed its end by the second.
      await new Promise<void>((resolve) => place.afterLayout(resolve));
      const [mine, now] = await Promise.all([place.row()?.measure(), list.measure()]);
      if (!mine || !now || Math.abs(mine.pagePosition.y - (now.pagePosition.y + rowBelow)) <= TOLERANCE) return;
      // The index is looked up now: older pages may have been added above since.
      const index = place.index();
      if (index >= 0 && place.current(list)) list.scrollToIndex({ index, viewPosition: 0, viewOffset: itemBelow, animated: false });
    } catch {
      // A layout that cannot be read: the group still opens, once.
      try { toggle(); } catch { /* the group's own toggle failed: nothing more to do */ }
    } finally {
      clearTimeout(timer);
      opening.delete(id);
    }
  })();
}
