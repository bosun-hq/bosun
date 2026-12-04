// Motion of Fish Charts (#674), pure: durations, delays, the easing, when a chart starts, and the
// switch for reduced motion. The charts feed these to NSH's animated values.

export const MOTION = {
  barGrow: 700,
  barStagger: 22,
  /** The stagger of a long row of bars is squeezed so the last bar still starts within this. */
  staggerBudget: 600,
  lineDraw: 1100,
  areaFade: 900,
  areaDelay: 350,
  morph: 520,
  hotspot: 240,
  highlight: 200,
  tooltip: 220,
  /** A chart starts when this much of it is in view. */
  inView: 0.2,
  easing: [0.2, 0.8, 0.2, 1] as [number, number, number, number],
} as const;

/** `ms`, or 0 when the user asked for less motion. */
export const duration = (ms: number, reduced: boolean) => (reduced ? 0 : ms);

/** The delay before bar `index` of `count` starts growing: 22ms apart, squeezed for a long row. */
export function barDelay(index: number, count: number): number {
  if (count <= 1) return 0;
  const step = Math.min(MOTION.barStagger, MOTION.staggerBudget / (count - 1));
  return Math.round(index * step);
}

/** How long the whole row of bars takes to grow in. */
export const barsTotal = (count: number) => barDelay(Math.max(0, count - 1), count) + MOTION.barGrow;

/** Whether at least `fraction` of a chart is inside the viewport: `top` its top, `height` its height, `viewport` the viewport's. */
export function inViewEnough(top: number, height: number, viewport: number, fraction: number = MOTION.inView): boolean {
  if (height <= 0) return top >= 0 && top <= viewport;
  const visible = Math.min(top + height, viewport) - Math.max(top, 0);
  return visible >= height * fraction;
}

/** How a chart waits to come into view: it asks where it is, slower and slower, and starts anyway when it cannot tell. */
export const REVEAL = { pollInitial: 200, pollMax: 500, backoff: 1.5, giveUpAfter: 2000 } as const;

/** The wait before the poll after `attempt` polls (0 first): 200ms, growing by half, at most 500ms. */
export const pollDelay = (attempt: number) => Math.min(REVEAL.pollMax, Math.round(REVEAL.pollInitial * REVEAL.backoff ** attempt));

/** What a poll found: where the chart is, or null (the view is not in the tree) or "error" (the measure failed). */
export type Measured = { top: number; height: number } | null | "error";

/**
 * One poll: `start` when enough of the chart is in view, or when its place has been unknown for `giveUpAfter` ms (a
 * null or failed measure must not leave the columns at zero for ever). A chart known to be out of view waits, at
 * any length. `unknownMs` is the time spent without an answer, `waited` the wait that led to this poll.
 */
export function revealStep(unknownMs: number, m: Measured, viewport: number, waited: number): { start: boolean; unknownMs: number } {
  if (m === null || m === "error") {
    const next = unknownMs + waited;
    return { start: next >= REVEAL.giveUpAfter, unknownMs: next };
  }
  return { start: inViewEnough(m.top, m.height, viewport), unknownMs: 0 };
}
