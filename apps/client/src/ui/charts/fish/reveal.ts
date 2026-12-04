// When a chart starts to move (#674): once about 20% of it is in view, at once with reduced motion. NSH has no
// intersection observer, so the chart asks its view where it is (`measure`, scrolling included) while it waits,
// slower and slower (200ms growing to 500ms), and stops asking when it has started. A measure that returns null,
// throws or never answers does not leave the columns at zero: after 2s without an answer the chart starts anyway.
import { cleanup, reduceMotion, signal, windowSize, type ViewRef } from "nsh";
import { pollDelay, revealStep, type Measured } from "./motion";

export function createReveal() {
  const started = signal(reduceMotion());
  let ref: ViewRef | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let unknownMs = 0;
  let waited = 0;
  let gone = false;
  let running = false;

  const stop = () => {
    gone = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const measure = async (): Promise<Measured> => {
    try {
      const m = await ref?.measure();
      return m ? { top: m.pagePosition.y, height: m.bounds.size.height } : null;
    } catch {
      return "error";
    }
  };
  const poll = async () => {
    timer = null;
    if (started() || gone) return;
    const step = revealStep(unknownMs, await measure(), windowSize().height, waited);
    unknownMs = step.unknownMs;
    if (step.start) {
      started.set(true);
      stop();
      return;
    }
    waited = pollDelay(attempt++);
    if (!gone) timer = setTimeout(() => void poll(), waited);
  };
  cleanup(stop);

  return {
    started,
    /** The `ref` of the chart's view. */
    bind(view: ViewRef | null | undefined) {
      ref = view ?? null;
      if (ref && !started() && !running && !gone) {
        running = true;
        void poll();
      }
    },
    /** Starts it now (a chart shown with its data already seen). */
    start() {
      started.set(true);
      stop();
    },
  };
}
