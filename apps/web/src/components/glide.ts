const SHORTEST_MS = 260;
const LONGEST_MS = 480;
/** From further away the way starts this many screens before the end: faster than that, the rows only flicker. */
const MOST_SCREENS = 3;

const still = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * Scrolls to the end, also when the end moves on the way because an answer is still being written.
 * Calls `onEnd` when it got there. The function that it returns stops it where it is; `onEnd` is not called then.
 * Returns nothing if there is no way to go, or if the person wants no motion.
 */
export function glideToEnd(el: HTMLElement, onEnd: () => void): (() => void) | undefined {
  const end = () => el.scrollHeight - el.clientHeight;
  const way = Math.min(end() - el.scrollTop, el.clientHeight * MOST_SCREENS);
  if (way < 2 || still()) return;
  const lasts = SHORTEST_MS + (LONGEST_MS - SHORTEST_MS) * (way / (el.clientHeight * MOST_SCREENS));
  let began: number | undefined;
  let before = 1;
  let frame = requestAnimationFrame(function step(now) {
    began ??= now;
    const left = 1 - Math.min(1, (now - began) / lasts);
    // A share of the way that is left from here. What was sent can come in, and the input can shrink, after the start:
    // a way that was measured before that would first throw the view back or ahead.
    const rest = Math.min(end() - el.scrollTop, el.clientHeight * MOST_SCREENS);
    el.scrollTop = end() - rest * (left / before) ** 3;
    before = left;
    if (left > 0) frame = requestAnimationFrame(step);
    else onEnd();
  });
  return () => cancelAnimationFrame(frame);
}
