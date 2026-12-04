// The collapsed, live run row rolls through its steps like a ticker: the row shows one step at a time and swaps to the
// newest when it starts. This is the state machine, pure and clocked by the caller, so a burst of fast steps does not strobe:
//   - a step is shown at least TICKER_DWELL_MS before the next replaces it;
//   - the swap always goes to the newest step at the moment it happens (latest wins; steps that came and went in between are
//     skipped, never queued);
//   - when the run is no longer live (it finished, or it is an orphan the turn left behind) the ticker is idle and stays so:
//     it never schedules anything, so a record that never settled cannot tick forever.
// It shows only ids it is given; what a step is called is the model's (data/tool-steps.ts), never made up here.

/** How long a step stays on the row before the next one may replace it. */
export const TICKER_DWELL_MS = 350;

export type TickerState = {
  /** The id of the step on the row; `null` while the ticker is idle. */
  shown: string | null;
  /** When it came onto the row. */
  since: number;
};

export const TICKER_IDLE: TickerState = { shown: null, since: 0 };

export type TickerUpdate = {
  state: TickerState;
  /** Ask again in this many milliseconds (the newest step must wait out the dwell); absent when nothing is pending. */
  wait?: number;
};

/**
 * One step of the machine. `latest` is the id of the run's newest step while the run is live, and `null` when it is not
 * (settled, idle thread, orphan): the ticker then goes idle. `now` is the caller's clock in milliseconds.
 */
export function tickerStep(state: TickerState, latest: string | null, now: number, dwell = TICKER_DWELL_MS): TickerUpdate {
  if (latest === null) return { state: TICKER_IDLE };
  if (state.shown === null) return { state: { shown: latest, since: now } };
  if (state.shown === latest) return { state };
  const wait = state.since + dwell - now;
  if (wait <= 0) return { state: { shown: latest, since: now } };
  // A clock that stepped back never holds a step longer than the dwell.
  return { state, wait: Math.min(wait, dwell) };
}

/** The slide and fade a new step comes in with; none when the user asked for less motion (the swap is then a plain change). */
export function swapMotion(reduced: boolean) {
  return reduced ? undefined : { keyframes: { opacity: [0, 1], translateY: [8, 0] }, duration: 180, easing: "easeOut" as const };
}
