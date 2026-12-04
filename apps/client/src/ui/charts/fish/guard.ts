// A canvas draw that may throw (#674), pure. A chart that is given an `onError` stops drawing after the first failure and tells
// its owner once (in the next microtask), who can show something else (a table); a chart with no owner to tell throws as it always
// did, so a failure is never swallowed.

export function guardedDraw<C>(draw: (cx: C) => void, onError?: () => void): (cx: C) => void {
  if (!onError) return draw;
  let failed = false;
  return (cx) => {
    if (failed) return;
    try {
      draw(cx);
    } catch {
      failed = true;
      queueMicrotask(onError);
    }
  };
}
