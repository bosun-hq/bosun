// The step list of an opened run (#578): a long list sits in a scroll area of its own, so the transcript does not grow with
// the run. Rows are 30 points with 2 between; the area shows about eight of them and fades its top and bottom edges only
// where there is more to scroll (two gradient strips of the card's surface over the ends, no mask: it draws everywhere). Pure, so the thresholds and the fade are data.

/** A list of more rows than this scrolls inside its own area. */
export const STEP_LIST_ROWS = 8;
const ROW_HEIGHT = 30;
const ROW_GAP = 2;
/** The area's height: eight rows and the gaps between them. */
export const STEP_LIST_HEIGHT = STEP_LIST_ROWS * ROW_HEIGHT + (STEP_LIST_ROWS - 1) * ROW_GAP;
/** How far an edge fades. */
export const STEP_FADE = 14;
/**
 * The area is the eight rows plus one fade's height: the fade of a list that has more below covers only the top of the ninth
 * row peeking in under it, never one of the eight rows (the same at the top edge when scrolled), and the strip does not take
 * touches (class and style), so a row under it still presses.
 */
export const STEP_AREA_HEIGHT = STEP_LIST_HEIGHT + STEP_FADE;
/** Within this many points of an end counts as being at it. */
const SLACK = 4;

export const listScrolls = (rows: number) => rows > STEP_LIST_ROWS;

export type Edges = { /** There is more above. */ top: boolean; /** There is more below. */ bottom: boolean };

/** Before the area has reported its position it is at the top: more below, nothing above. */
export const START_EDGES: Edges = { top: false, bottom: true };

/** Which edges have more behind them, from the area's scroll offset, its own height and its content's height. */
export function edgesOf(offset: number, viewport: number, content: number): Edges {
  return { top: offset > SLACK, bottom: offset + viewport < content - SLACK };
}

/** At the bottom (or with nothing to scroll): the reader is following the end, so a new row may carry the list along. */
export const followsEnd = (edges: Edges) => !edges.bottom;

/**
 * One faded edge: `color` (the card's own surface) fully over the content's end and clear at the other, over `STEP_FADE`
 * points. Drawn only on an edge that has more behind it, so the list is never faded where it simply begins or ends.
 */
export const fadeGradient = (edge: "top" | "bottom", color: string) =>
  `linear-gradient(${edge === "top" ? "to bottom" : "to top"}, ${color}, transparent)`;

/** How long after the list scrolled itself to the end its own scroll events are not taken for the reader's. */
export const PIN_MS = 150;

/**
 * Whether the reader is following the end. Only the reader's scrolling decides: an event whose offset did not change is the
 * content growing under a list that stayed where it was (a burst of rows), and one inside `PIN_MS` of the list's own scroll
 * to the end is that scroll still settling; neither is the reader leaving the end.
 */
export function nextFollowing(following: boolean, event: { moved: boolean; edges: Edges; pinned: boolean }): boolean {
  if (!event.moved || event.pinned) return following;
  return followsEnd(event.edges);
}
