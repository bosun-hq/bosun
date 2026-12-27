// Text that arrives in pieces, shown as if it were written. Runtimes send a sentence at a time, and the way here collects
// more of it, so each piece is spread over the time until the next one is due. The screen stays less than half a second
// behind what arrived, and the end of the answer shows at once.

/** The most that the shown text stays behind. */
export const MOST_BEHIND_MS = 450;
const SHORTEST_MS = 60;
/** Between two draws. Longer when a draw is slow, so that typing and scrolling keep up. */
const DRAW_MS = 32;

export interface LiveTextState {
  /** All of the text that arrived. */
  text: string;
  /** How much of it shows. It has a fraction, so that slow text moves too. */
  shown: number;
  /** Characters per millisecond. */
  speed: number;
  /** The usual time between two pieces, and when the last one came. */
  every: number;
  at: number;
}

/** What is there when a thread opens shows at once. */
export const liveText = (text: string, now: number): LiveTextState => ({ text, shown: text.length, speed: 0, every: 150, at: now });

export function arrive(state: LiveTextState, text: string, now: number): LiveTextState {
  if (text === state.text) return state;
  // Something else than more of the same text: nothing of it is new to the reader in a way that could be spread.
  if (!text.startsWith(state.text)) return { ...liveText(text, now), every: state.every };
  const gap = now - state.at;
  // A pause, such as for a command, says nothing about the pace of the text.
  // One late piece is taken for the start of more: text that waits a little is calmer than text that stops.
  const every = gap > 1_500 ? state.every : gap > state.every ? (state.every + gap) / 2 : state.every * 0.85 + gap * 0.15;
  const over = Math.min(MOST_BEHIND_MS, Math.max(SHORTEST_MS, every * 1.25));
  return { text, shown: state.shown, speed: (text.length - state.shown) / over, every, at: now };
}

export const advance = (state: LiveTextState, ms: number): LiveTextState =>
  ({ ...state, shown: Math.min(state.text.length, state.shown + state.speed * ms) });

/** The text up to `end`, without half a character at its end. */
export function cutText(text: string, end: number): string {
  let at = Math.floor(end);
  // The second half of a pair, a joiner with what it joins, and marks on the character before.
  while (at < text.length && (/[\uDC00-\uDFFF\u200D\uFE0E\uFE0F\u20E3\p{M}]/u.test(text[at]!) || text[at - 1] === "\u200D")) at++;
  return text.slice(0, at);
}

/** When to draw next, after a draw that took `cost`. */
export const nextDraw = (cost: number) => Math.min(250, Math.max(DRAW_MS, cost * 3));
